/**
 * REFERENCE ONLY. This is the site's server half, copied as it runs. It is not
 * compiled here: it needs the site's database (`prisma`), its admin switch
 * (`getSiteConfig`) and its reader of pump.fun sharing configs
 * (`readSharingConfig`). It is published so the checks made before a launch
 * may point at a vault can be reviewed.
 */
/**
 * Quantum Vault, server side. Holds no key and signs nothing: it keeps the
 * registry of vaults (public data), checks a creator's backup proof, and reads
 * the chain before a launch is allowed to point at a vault.
 */
import { randomBytes } from 'crypto';
import { PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import { prisma } from '@/lib/db';
import { getSiteConfig } from '@/lib/admin/site-config';
import { readSharingConfig } from '@/lib/holder-rewards/split';
import { backupChallenge } from './challenge';
import { verifyBytes } from './falcon';
import { publicKeyFromHex, publicKeyHex } from './keyfile';
import { FALCON_SCHEME_ID, QV_PROGRAM_ID, VECTOR_ACCOUNT_LEN, vaultAddressOf, vectorAddress } from './vector';

/** A wallet rarely needs more than a few; the cap keeps the table from being filled by one session. */
export const MAX_VAULTS_PER_WALLET = 20;
const CHALLENGE_TTL_MS = 10 * 60_000;

export class VaultError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

let programCheck: { ok: boolean; at: number } | null = null;

/** Is our vault program deployed on the cluster this server talks to? Cached for a minute. */
export async function vaultProgramDeployed(connection: Connection): Promise<boolean> {
  if (programCheck && Date.now() - programCheck.at < 60_000) return programCheck.ok;
  // A failed read throws and is not cached: only a definite answer is remembered.
  const info = await connection.getAccountInfo(QV_PROGRAM_ID);
  programCheck = { ok: info?.executable === true, at: Date.now() };
  return programCheck.ok;
}

/**
 * The switch every vault route reads. A read error or a missing program means
 * "off": nothing irreversible is ever pointed at a vault that cannot be opened.
 */
export async function vaultFeatureOn(connection: Connection): Promise<boolean> {
  try {
    const cfg = await getSiteConfig();
    if (cfg.features.quantumVault !== true) return false;
    return await vaultProgramDeployed(connection);
  } catch {
    return false;
  }
}

export interface VaultChainState {
  /** The vector account exists, belongs to our program and holds a Falcon key. */
  initialized: boolean;
  /** Lamports in the vault. */
  lamports: bigint;
  /** What the vault must keep to stay rent-exempt. */
  rentReserve: bigint;
  /** The vault is a plain system account (or does not exist yet). */
  systemOwned: boolean;
}

let rentReserve: bigint | null = null;

export async function vaultChainState(connection: Connection, vector: PublicKey): Promise<VaultChainState> {
  const vault = vaultAddressOf(vector);
  const [vec, acc] = await connection.getMultipleAccountsInfo([vector, vault], 'confirmed');
  rentReserve ??= BigInt(await connection.getMinimumBalanceForRentExemption(0));
  return {
    initialized:
      !!vec && vec.owner.equals(QV_PROGRAM_ID) && vec.data.length === VECTOR_ACCOUNT_LEN && vec.data[72] === FALCON_SCHEME_ID,
    lamports: BigInt(acc?.lamports ?? 0),
    rentReserve,
    systemOwned: !acc || (acc.owner.equals(SystemProgram.programId) && !acc.executable && acc.data.length === 0),
  };
}

/** Start a backup check: a one-time nonce the creator's Falcon key must sign. */
export async function issueBackupChallenge(wallet: string, publicKeyHexIn: unknown) {
  let publicKey: Uint8Array;
  try {
    publicKey = publicKeyFromHex(publicKeyHexIn);
  } catch {
    throw new VaultError('Invalid Falcon-512 public key');
  }
  const vector = vectorAddress(publicKey);
  const vault = vaultAddressOf(vector).toBase58();
  const existing = await prisma.quantumVault.findUnique({ where: { wallet_vault: { wallet, vault } }, select: { id: true } });
  if (!existing) {
    // Checks that were started and never finished are dropped once they expire.
    await prisma.quantumVault.deleteMany({ where: { provenAt: null, challengeExpiresAt: { lt: new Date() } } });
    const count = await prisma.quantumVault.count({ where: { wallet } });
    if (count >= MAX_VAULTS_PER_WALLET) throw new VaultError(`A wallet can register up to ${MAX_VAULTS_PER_WALLET} vaults`, 409);
  }
  const nonce = randomBytes(24).toString('hex');
  const data = { challenge: nonce, challengeExpiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) };
  await prisma.quantumVault.upsert({
    where: { wallet_vault: { wallet, vault } },
    create: { wallet, vault, vector: vector.toBase58(), publicKey: publicKeyHex(publicKey), ...data },
    update: data,
  });
  return { vault, vector: vector.toBase58(), nonce };
}

/**
 * Finish the backup check. The nonce is spent whether or not the signature is
 * good, so a failed attempt cannot be retried against the same challenge.
 */
export async function proveBackup(wallet: string, vault: string, signatureHex: unknown): Promise<void> {
  if (typeof signatureHex !== 'string' || signatureHex.length < 2 || signatureHex.length > 4096 || !/^[0-9a-f]+$/i.test(signatureHex)) {
    throw new VaultError('Invalid signature');
  }
  const row = await prisma.quantumVault.findUnique({ where: { wallet_vault: { wallet, vault } } });
  if (!row || !row.challenge || !row.challengeExpiresAt) throw new VaultError('Start the backup check again', 409);
  // Spend the nonce first; only the request that cleared it may go on.
  const spent = await prisma.quantumVault.updateMany({
    where: { id: row.id, challenge: row.challenge },
    data: { challenge: null, challengeExpiresAt: null },
  });
  if (spent.count !== 1) throw new VaultError('Start the backup check again', 409);
  if (row.challengeExpiresAt.getTime() < Date.now()) throw new VaultError('The backup check expired. Start it again', 409);
  const ok = verifyBytes(
    publicKeyFromHex(row.publicKey),
    backupChallenge(wallet, vault, row.challenge),
    Uint8Array.from(Buffer.from(signatureHex, 'hex'))
  );
  if (!ok) throw new VaultError('This key file does not open that vault', 403);
  await prisma.quantumVault.update({ where: { id: row.id }, data: { provenAt: row.provenAt ?? new Date() } });
}

/**
 * The vault a launch may send the creator's share to: registered by this
 * wallet's own session (the routes check the session), backup proven, key on chain, vault funded. The fee
 * split can be set once, so every one of these is checked right before the
 * transaction is built, and the address comes from our registry, not the body.
 */
export async function resolveLaunchVault(connection: Connection, wallet: string, vault: unknown): Promise<PublicKey> {
  if (typeof vault !== 'string' || vault.length < 32 || vault.length > 44) throw new VaultError('Invalid vault');
  if (!(await vaultFeatureOn(connection))) throw new VaultError('Quantum Vault is not switched on', 503, 'VAULT_OFF');
  const row = await prisma.quantumVault.findUnique({ where: { wallet_vault: { wallet, vault } } });
  if (!row) throw new VaultError('This vault is not registered for your wallet', 403);
  if (!row.provenAt) throw new VaultError('Finish the backup check for this vault first', 409, 'VAULT_NOT_PROVEN');
  const publicKey = publicKeyFromHex(row.publicKey);
  const vector = vectorAddress(publicKey);
  const address = vaultAddressOf(vector);
  // The row was derived from the key when it was written; derive again rather than trust it.
  if (address.toBase58() !== row.vault || address.toBase58() !== vault) throw new VaultError('Vault record does not match its key', 500);
  const state = await vaultChainState(connection, vector);
  if (!state.initialized) throw new VaultError('This vault is not registered on chain yet', 409, 'VAULT_NOT_INITIALIZED');
  if (!state.systemOwned) throw new VaultError('This vault address cannot receive fees', 409);
  if (state.lamports < state.rentReserve) throw new VaultError('This vault does not hold its rent reserve yet', 409, 'VAULT_NOT_FUNDED');
  return address;
}

/** Vault addresses registered (and proven) by a wallet. */
export async function provenVaultsOf(wallet: string): Promise<string[]> {
  const rows = await prisma.quantumVault.findMany({ where: { wallet, provenAt: { not: null } }, select: { vault: true } });
  return rows.map((r) => r.vault);
}

/**
 * Record on the coin which of its creator's vaults its sharing config pays.
 * Read from the chain; a coin without such a shareholder is left alone, and a
 * recorded vault is never rewritten (the split itself cannot change).
 */
export async function syncTokenVault(connection: Connection, mint: string): Promise<string | null> {
  const token = await prisma.token.findUnique({
    where: { mint },
    select: { quantumVault: true, creator: { select: { walletAddress: true } } },
  });
  if (!token) return null;
  if (token.quantumVault) return token.quantumVault;
  // No vault, no chain read: a launch by a creator without one costs nothing extra.
  const vaults = await provenVaultsOf(token.creator.walletAddress);
  if (!vaults.length) return null;
  const cfg = await readSharingConfig(connection, new PublicKey(mint)).catch(() => null);
  if (!cfg || !cfg.adminRevoked) return null;
  const hit = cfg.shareholders.find((s) => vaults.includes(s.address));
  if (!hit) return null;
  await prisma.token.updateMany({ where: { mint, quantumVault: null }, data: { quantumVault: hit.address } });
  return hit.address;
}
