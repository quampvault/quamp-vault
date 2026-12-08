/**
 * Quantum Vault from the command line, without any website.
 *
 *   status    show a vault's address and balance (needs only the key file)
 *   collect   move a coin's creator fees from pump.fun into its vault
 *   withdraw  send SOL out of the vault, signed with the Falcon key file
 *
 * Nothing is sent unless you add --yes. Without it the transaction is built
 * and simulated against the network, and the result is printed.
 *
 * The key file and the payer keypair are read from disk and used only in this
 * process. Nothing is sent anywhere except the signed transaction, to the RPC
 * node you choose with --rpc.
 *
 *   npx tsx scripts/vault.ts status   --key quamp-vault-XXXXXXXX.json
 *   npx tsx scripts/vault.ts collect  --mint <coin address> --payer payer.json [--yes]
 *   npx tsx scripts/vault.ts withdraw --key quamp-vault-XXXXXXXX.json --payer payer.json \
 *                                     --to <your address> --sol 0.5|all [--yes]
 *
 * --rpc <url>   defaults to https://api.mainnet-beta.solana.com
 * --payer       a Solana CLI keypair file (JSON array of 64 numbers). It pays
 *               the network fee only, about 0.00005 SOL per transaction.
 */
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { buildWithdrawal, parseSol, readVaultOnChain, sameMessage, sendUntilConfirmed } from '../src/client';
import { buildCollectTransaction } from '../src/collect';
import { parseKeyFile } from '../src/keyfile';
import { QV_PROGRAM_ID, vaultAddress, vectorAddress } from '../src/vector';

const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function usage(message?: string): never {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    [
      'Usage:',
      '  vault.ts status   --key <key file> [--rpc <url>]',
      '  vault.ts collect  --mint <coin address> --payer <keypair file> [--rpc <url>] [--yes]',
      '  vault.ts withdraw --key <key file> --payer <keypair file> --to <address> --sol <amount|all> [--rpc <url>] [--yes]',
      '',
      'Without --yes nothing is sent: the transaction is only simulated.',
    ].join('\n')
  );
  process.exit(2);
}

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | true> } {
  const [command, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) usage(`unexpected argument "${a}"`);
    const name = a.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) flags.set(name, true);
    else {
      flags.set(name, next);
      i++;
    }
  }
  return { command: command ?? '', flags };
}

function text(flags: Map<string, string | true>, name: string): string {
  const v = flags.get(name);
  if (typeof v !== 'string' || !v) usage(`--${name} is required`);
  return v;
}

function address(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    usage(`${what} is not a Solana address: ${value}`);
  }
}

function readPayer(path: string): Keypair {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    usage(`cannot read the payer keypair file ${path}`);
  }
  if (!Array.isArray(raw) || raw.length !== 64 || !raw.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    usage(`${path} is not a Solana keypair file (a JSON array of 64 numbers)`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

const sol = (lamports: bigint) => {
  const whole = lamports / 1_000_000_000n;
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, '0');
  return `${whole}.${frac} SOL`;
};

/** Simulate, print the outcome, and return true when it would succeed. */
async function simulate(connection: Connection, tx: VersionedTransaction): Promise<boolean> {
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed' });
  if (sim.value.err) {
    console.log(`Simulation FAILED: ${JSON.stringify(sim.value.err)}`);
    for (const line of (sim.value.logs ?? []).slice(-12)) console.log(`  ${line}`);
    return false;
  }
  console.log(`Simulation OK (${sim.value.unitsConsumed ?? '?'} compute units).`);
  return true;
}

async function status(connection: Connection, flags: Map<string, string | true>): Promise<void> {
  const keypair = parseKeyFile(readFileSync(text(flags, 'key'), 'utf8'));
  const state = await readVaultOnChain(connection, keypair.publicKey);
  const free = state.lamports > state.rentReserve ? state.lamports - state.rentReserve : 0n;
  console.log(`Program        ${QV_PROGRAM_ID.toBase58()}${state.programDeployed ? '' : '  (NOT FOUND on this network)'}`);
  console.log(`Vault          ${vaultAddress(keypair.publicKey).toBase58()}`);
  console.log(`Key account    ${vectorAddress(keypair.publicKey).toBase58()}  ${state.initialized ? 'registered' : 'NOT registered'}`);
  console.log(`Balance        ${sol(state.lamports)}`);
  console.log(`Rent reserve   ${sol(state.rentReserve)}  (always stays in the vault)`);
  console.log(`Withdrawable   ${sol(free)}`);
}

async function collect(connection: Connection, flags: Map<string, string | true>): Promise<void> {
  const mint = address(text(flags, 'mint'), '--mint');
  const payer = readPayer(text(flags, 'payer'));
  const built = await buildCollectTransaction(connection, mint, payer.publicKey);
  console.log(`Coin           ${mint.toBase58()}`);
  console.log(`At pump.fun    ${sol(BigInt(built.waitingLamports))} in the creator vault (fees not yet swept off the curve are added on top)`);
  if (!built.transaction) {
    console.log('Nothing to collect right now.');
    return;
  }
  const tx = VersionedTransaction.deserialize(Buffer.from(built.transaction, 'base64'));
  if (!(await simulate(connection, tx))) process.exit(1);
  if (flags.get('yes') !== true) {
    console.log('Not sent. Add --yes to send it.');
    return;
  }
  const { lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.sign([payer]);
  const signature = await sendUntilConfirmed(connection, tx, lastValidBlockHeight);
  console.log(`Collected. Transaction ${signature}`);
}

async function withdraw(connection: Connection, flags: Map<string, string | true>): Promise<void> {
  const keypair = parseKeyFile(readFileSync(text(flags, 'key'), 'utf8'));
  const payer = readPayer(text(flags, 'payer'));
  const to = address(text(flags, 'to'), '--to');
  const amount = text(flags, 'sol');

  const state = await readVaultOnChain(connection, keypair.publicKey);
  if (!state.programDeployed) fail(`the vault program ${QV_PROGRAM_ID.toBase58()} is not on this network`);
  const free = state.lamports > state.rentReserve ? state.lamports - state.rentReserve : 0n;
  const lamports = amount === 'all' ? free : parseSol(amount);
  if (lamports === null) usage(`--sol must be an amount like 0.5, or "all"`);
  if (lamports <= 0n) fail('there is nothing to withdraw: the vault holds only its rent reserve');
  if (lamports > free) fail(`the vault can pay out at most ${sol(free)}`);

  const payerBalance = BigInt(await connection.getBalance(payer.publicKey, 'confirmed'));
  console.log(`Vault          ${vaultAddress(keypair.publicKey).toBase58()}`);
  console.log(`Withdraw       ${sol(lamports)}  of ${sol(free)} withdrawable`);
  console.log(`To             ${to.toBase58()}`);
  console.log(`Fee payer      ${payer.publicKey.toBase58()}  (${sol(payerBalance)})`);
  if (payerBalance < 100_000n) fail('the fee payer needs at least 0.0001 SOL for the network fee');

  const built = await buildWithdrawal({ connection, keypair, feePayer: payer.publicKey, to, lamports });
  if (!(await simulate(connection, built.transaction))) process.exit(1);
  if (flags.get('yes') !== true) {
    console.log('Not sent. Add --yes to send it.');
    return;
  }
  built.transaction.sign([payer]);
  if (!sameMessage(built.transaction, built.messageBytes)) throw new Error('The transaction changed after the Falcon signature. Nothing was sent.');
  const signature = await sendUntilConfirmed(connection, built.transaction, built.lastValidBlockHeight);
  console.log(`Withdrawn. Transaction ${signature}`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const rpc = typeof flags.get('rpc') === 'string' ? (flags.get('rpc') as string) : DEFAULT_RPC;
  const connection = new Connection(rpc, 'confirmed');
  if (command === 'status') return status(connection, flags);
  if (command === 'collect') return collect(connection, flags);
  if (command === 'withdraw') return withdraw(connection, flags);
  usage(command ? `unknown command "${command}"` : undefined);
}

main().catch((e: unknown) => {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
