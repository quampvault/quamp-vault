/**
 * Quantum Vault, browser side (no React). The Falcon secret key exists only
 * inside these functions' arguments: it is read from the creator's file,
 * used to sign, and never sent anywhere.
 */
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from '@solana/web3.js';
import { backupChallenge } from './challenge';
import { signBytes, signVaultDigest, type FalconKeypair } from './falcon';
import { publicKeyHex, serializeKeyFile } from './keyfile';
import {
  QV_PROGRAM_ID,
  VECTOR_ACCOUNT_LEN,
  advanceDigest,
  advanceInstruction,
  initializeInstruction,
  nonceFromAccountData,
  vaultAddress,
  vaultPassthroughInstruction,
  vaultTransfer,
  vectorAddress,
} from './vector';

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface VaultCoin {
  mint: string;
  name: string;
  symbol: string;
  imageUri: string | null;
  /** Creator fees still at pump.fun that a Collect would move. null = unknown, never shown as zero. */
  waitingLamports: bigint | null;
}

export interface VaultView {
  vault: string;
  vector: string;
  publicKey: string;
  /** null = the chain could not be read. Never shown as zero. */
  initialized: boolean | null;
  lamports: bigint | null;
  rentReserve: bigint | null;
  coins: VaultCoin[];
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

async function readError(res: Response, fallback: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return new Error(body && typeof body.error === 'string' && body.error ? body.error : fallback);
}

const big = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);

/** Is the feature on for this site? False on any error: a feature that might exist is not offered. */
export async function fetchVaultEnabled(): Promise<boolean> {
  try {
    const res = await fetch('/api/quantum-vault?status=1', { cache: 'no-store' });
    const body = (await res.json()) as { enabled?: unknown };
    return res.ok && body.enabled === true;
  } catch {
    return false;
  }
}

/** The signed-in wallet's proven vaults. `fetchWithAuth` asks for the wallet sign-in when needed. */
export async function fetchVaults(fetchWithAuth: Fetch): Promise<VaultView[]> {
  const res = await fetchWithAuth('/api/quantum-vault', { cache: 'no-store' });
  if (!res.ok) throw await readError(res, 'Could not load your vaults');
  const body = (await res.json()) as { vaults?: unknown };
  if (!Array.isArray(body.vaults)) return [];
  return (body.vaults as Record<string, unknown>[]).flatMap((v) => {
    if (typeof v.vault !== 'string' || typeof v.vector !== 'string' || typeof v.publicKey !== 'string') return [];
    return [
      {
        vault: v.vault,
        vector: v.vector,
        publicKey: v.publicKey,
        initialized: typeof v.initialized === 'boolean' ? v.initialized : null,
        lamports: big(v.lamports),
        rentReserve: big(v.rentReserve),
        coins: Array.isArray(v.coins)
          ? (v.coins as Record<string, unknown>[]).map((c) => ({
              mint: String(c.mint),
              name: String(c.name ?? ''),
              symbol: String(c.symbol ?? ''),
              imageUri: typeof c.imageUri === 'string' ? c.imageUri : null,
              waitingLamports: big(c.waitingLamports),
            }))
          : [],
      },
    ];
  });
}

/**
 * The backup check: the key read back from the creator's file signs a
 * one-time challenge, and the server verifies it against the public key.
 * Proves that the saved file opens the vault, before anything points at it.
 */
export async function proveBackup(fetchWithAuth: Fetch, keypair: FalconKeypair): Promise<string> {
  const post = (url: string, body: unknown) =>
    fetchWithAuth(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const res = await post('/api/quantum-vault/challenge', { publicKey: publicKeyHex(keypair.publicKey) });
  if (!res.ok) throw await readError(res, 'Could not start the backup check');
  const c = (await res.json()) as { wallet?: unknown; vault?: unknown; nonce?: unknown };
  const vault = vaultAddress(keypair.publicKey).toBase58();
  // Never sign for a vault other than this key's own, whatever the server says.
  if (c.vault !== vault || typeof c.wallet !== 'string' || typeof c.nonce !== 'string') {
    throw new Error('The server answered for a different vault');
  }
  const signature = signBytes(keypair.secretKey, backupChallenge(c.wallet, vault, c.nonce));
  const done = await post('/api/quantum-vault/register', { vault, signature: toHex(signature) });
  if (!done.ok) throw await readError(done, 'The backup check failed');
  return vault;
}

export interface VaultOnChain {
  programDeployed: boolean;
  initialized: boolean;
  lamports: bigint;
  rentReserve: bigint;
  nonce: Uint8Array | null;
}

export async function readVaultOnChain(connection: Connection, publicKey: Uint8Array): Promise<VaultOnChain> {
  const vector = vectorAddress(publicKey);
  const [program, vec, vault] = await connection.getMultipleAccountsInfo([QV_PROGRAM_ID, vector, vaultAddress(publicKey)], 'confirmed');
  const rentReserve = BigInt(await connection.getMinimumBalanceForRentExemption(0));
  const initialized = !!vec && vec.owner.equals(QV_PROGRAM_ID) && vec.data.length === VECTOR_ACCOUNT_LEN;
  return {
    programDeployed: program?.executable === true,
    initialized,
    lamports: BigInt(vault?.lamports ?? 0),
    rentReserve,
    nonce: initialized ? nonceFromAccountData(vec!.data) : null,
  };
}

/**
 * What is still missing on chain for a vault to receive fees: the key's
 * registration and the vault's rent reserve. Two small transactions rather
 * than one, so a wallet has room to add its own priority fee to each.
 */
export async function registrationTransactions(
  connection: Connection,
  payer: PublicKey,
  publicKey: Uint8Array
): Promise<VersionedTransaction[]> {
  const state = await readVaultOnChain(connection, publicKey);
  if (!state.programDeployed) throw new Error('The vault program is not available on this network');
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  const compile = (ixs: TransactionInstruction[]) =>
    new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  const txs: VersionedTransaction[] = [];
  if (!state.initialized) txs.push(compile([initializeInstruction(payer, publicKey)]));
  if (state.lamports < state.rentReserve) {
    txs.push(compile([SystemProgram.transfer({ fromPubkey: payer, toPubkey: vaultAddress(publicKey), lamports: state.rentReserve - state.lamports })]));
  }
  return txs;
}

/** Slots a signed withdrawal stays valid for: about a minute. A failed one cannot be replayed later. */
export const WITHDRAW_TTL_SLOTS = 150n;

export interface BuiltWithdrawal {
  transaction: VersionedTransaction;
  /** The exact message the Falcon key authorised. A wallet that changes it makes the withdrawal invalid. */
  messageBytes: Uint8Array;
  validUntil: bigint;
  /** Last block height the transaction's blockhash is good for. */
  lastValidBlockHeight: number;
}

/** Compute budget of a withdrawal: what two instructions get by default, stated so a wallet adds none of its own. */
export const WITHDRAW_COMPUTE_UNITS = 400_000;
/** Priority fee of a withdrawal, in micro-lamports per compute unit (0.00004 SOL at the full budget). */
export const WITHDRAW_PRIORITY_MICRO_LAMPORTS = 100_000;

/**
 * A withdrawal: `advance` with the Falcon signature, then the transfer out of
 * the vault. The wallet (`feePayer`) only pays the network fee.
 *
 * The Falcon signature covers the whole transaction, so a wallet must sign it
 * exactly as built. Wallets such as Phantom add their own instructions to a
 * transaction that has no signature and no compute budget yet. This one has
 * both: its own compute budget, and the signature of a one-time key made here
 * and thrown away (it holds nothing and authorises nothing).
 */
export async function buildWithdrawal(params: {
  connection: Connection;
  keypair: FalconKeypair;
  feePayer: PublicKey;
  to: PublicKey;
  lamports: bigint;
}): Promise<BuiltWithdrawal> {
  const { connection, keypair, feePayer, to, lamports } = params;
  if (lamports <= 0n) throw new Error('Enter an amount');
  const state = await readVaultOnChain(connection, keypair.publicKey);
  if (!state.initialized || !state.nonce) throw new Error('This vault is not registered on chain');
  if (lamports > state.lamports - state.rentReserve) throw new Error('The vault must keep its rent reserve');
  const [slot, { blockhash, lastValidBlockHeight }] = await Promise.all([connection.getSlot('confirmed'), connection.getLatestBlockhash('confirmed')]);
  const validUntil = BigInt(slot) + WITHDRAW_TTL_SLOTS;
  const pass = vaultPassthroughInstruction(keypair.publicKey, [vaultTransfer(keypair.publicKey, to, lamports)]);
  const seal = Keypair.generate();
  const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: WITHDRAW_COMPUTE_UNITS });
  limit.keys.push({ pubkey: seal.publicKey, isSigner: true, isWritable: false });
  const pre = [limit, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: WITHDRAW_PRIORITY_MICRO_LAMPORTS })];
  const digest = advanceDigest({ publicKey: keypair.publicKey, nonce: state.nonce, pre, post: [pass], feePayer, validUntil });
  const adv = advanceInstruction(keypair.publicKey, signVaultDigest(keypair.secretKey, digest), validUntil);
  const transaction = new VersionedTransaction(
    new TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions: [...pre, adv, pass] }).compileToV0Message()
  );
  transaction.sign([seal]);
  return { transaction, messageBytes: transaction.message.serialize(), validUntil, lastValidBlockHeight };
}

/** Thrown when a transaction was sent but no block took it before its blockhash ran out. */
export class NotIncludedError extends Error {
  constructor() {
    super('The network did not include the transaction in time. Nothing left the vault. Try again.');
  }
}

/**
 * Send a signed transaction and keep re-sending it until a block includes it.
 * One send is not enough on a busy network: an RPC node forwards a transaction
 * a few times and then forgets it. Sending the same bytes again is safe, since
 * a transaction can land only once.
 */
export async function sendUntilConfirmed(
  connection: Connection,
  transaction: VersionedTransaction,
  lastValidBlockHeight: number,
  pollMs = 2000
): Promise<string> {
  const raw = transaction.serialize();
  // The first send simulates, so a transaction that would fail is refused here.
  const signature = await connection.sendRawTransaction(raw, { preflightCommitment: 'confirmed', maxRetries: 0 });
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    const status = (await connection.getSignatureStatuses([signature]).catch(() => null))?.value[0];
    if (status?.err) throw new Error('The transaction failed on chain');
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return signature;
    const height = await connection.getBlockHeight('confirmed').catch(() => null);
    if (height !== null && height > lastValidBlockHeight) throw new NotIncludedError();
    await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
  }
}

/** True when a wallet returned the transaction with the same message it was given. */
export function sameMessage(tx: VersionedTransaction, expected: Uint8Array): boolean {
  const got = tx.message.serialize();
  return got.length === expected.length && got.every((b, i) => b === expected[i]);
}

/** Save the key file through the browser's download. */
export function downloadKeyFile(keypair: FalconKeypair): string {
  const vault = vaultAddress(keypair.publicKey).toBase58();
  const name = `quamp-vault-${vault.slice(0, 8)}.json`;
  const url = URL.createObjectURL(new Blob([serializeKeyFile(keypair)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

export const solText = (lamports: bigint, digits = 4) => (Number(lamports) / 1e9).toLocaleString('en-US', { maximumFractionDigits: digits });

/** Whole SOL text to lamports, exact (no floating point). Null when it is not an amount. */
export function parseSol(text: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(text.trim());
  if (!m) return null;
  return BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? '').padEnd(9, '0'));
}
