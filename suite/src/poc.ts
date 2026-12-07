/**
 * Quantum Vault proof of concept (localnet / devnet only).
 *
 * A vault whose funds move only with a Falcon-512 (post-quantum) signature,
 * checked on chain by our own deployment of Vector. The Ed25519 fee payer
 * only pays fees: it cannot move the vault's SOL on its own.
 *
 * Flow
 *   1. Register a Falcon-512 key: a Vector account (PDA) + its system PDA.
 *   2. "Fees come in": a plain SOL transfer to the system PDA, the address
 *      pump.fun creator fees or the platform treasury would pay to.
 *   3. Withdraw with a Falcon signature: Advance + system Passthrough.
 *   4. Attacks that must fail: no Falcon signature, another Falcon key,
 *      replay, swapped receiver, expired signature.
 *
 * Env
 *   QV_RPC          default http://127.0.0.1:8899 (devnet: https://api.devnet.solana.com)
 *   QV_KEYS_DIR     default ~/qv/keys
 *   QV_PROGRAM_ID   our Vector deployment (see vendor/vector-sdk/VENDORED.md)
 *
 * Refuses mainnet: it checks the cluster's genesis hash before sending.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  FALCON512,
  PROGRAM_ID,
  advanceVectorDigest,
  createInitializeFalcon512,
  createSystemPassthroughInstruction,
  createV1Transaction,
  falcon512Keygen,
  falcon512PublicKey,
  fetchVectorAccount,
  findSystemPda,
  findVectorPda,
  signAdvanceInstructionFalcon512,
  type Falcon512Keypair,
} from "../vendor/vector-sdk/src/index.js";

const RPC = process.env.QV_RPC ?? "http://127.0.0.1:8899";
const KEYS = process.env.QV_KEYS_DIR ?? join(homedir(), "qv", "keys");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const conn = new Connection(RPC, "confirmed");
const results: { step: string; ok: boolean; detail: string }[] = [];
const log = (step: string, ok: boolean, detail: string) => {
  results.push({ step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}  ${detail}`);
};

async function loadSolanaKey(name: string): Promise<Keypair> {
  const raw = JSON.parse(readFileSync(join(KEYS, `${name}.json`), "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

/** Falcon test key for this cluster, kept next to the Solana test keys (outside the repo). */
function loadFalconKey(file: string): Falcon512Keypair {
  const path = join(KEYS, file);
  if (existsSync(path)) {
    const secretKey = Uint8Array.from(Buffer.from(readFileSync(path, "utf8").trim(), "hex"));
    return { secretKey, publicKey: falcon512PublicKey(secretKey) };
  }
  const kp = falcon512Keygen();
  writeFileSync(path, Buffer.from(kp.secretKey).toString("hex"), { mode: 0o600 });
  return kp;
}

/** Send a V1 transaction; returns the signature, or throws with the program logs. */
async function send(ixs: TransactionInstruction[], payer: Keypair, extraSigners: Keypair[] = []) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = createV1Transaction({ feePayer: payer.publicKey, instructions: ixs, recentBlockhash: blockhash });
  await tx.sign([payer, ...extraSigners]);
  const size = tx.serialize().length;
  let sig: string;
  try {
    sig = await conn.sendTransaction(tx);
  } catch (e) {
    const x = e as { logs?: string[]; getLogs?: (c: unknown) => Promise<string[]> };
    const logs = x.logs ?? (await x.getLogs?.(conn).catch(() => undefined)) ?? [];
    throw new Error(`${e instanceof Error ? e.message : String(e)} ${logs.join(" ")}`);
  }
  const { value } = await conn.confirmTransaction(sig, "confirmed");
  if (value.err) throw new Error(`${sig} failed: ${JSON.stringify(value.err)}`);
  const info = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 } as never);
  const cu = (info as { meta?: { computeUnitsConsumed?: number } } | null)?.meta?.computeUnitsConsumed;
  return { sig, size, cu };
}

/**
 * An attack must be refused by the protection it targets: the error text
 * (message + program logs) must match `expect`, else it is a FAIL.
 */
async function mustFail(step: string, ixs: TransactionInstruction[], payer: Keypair, expect: RegExp) {
  try {
    const r = await send(ixs, payer);
    log(step, false, `went through! ${r.sig}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint =
      msg.match(/custom program error: (0x[0-9a-f]+)/i)?.[0] ??
      msg.match(/(MissingRequiredSignature|missing required signature[^"]*)/i)?.[0] ??
      msg.match(/"InstructionError":\[[^\]]*\]/)?.[0] ??
      msg.split("\n")[0].slice(0, 160);
    const ok = expect.test(msg);
    log(step, ok, ok ? `refused: ${hint}` : `failed for another reason (wanted ${expect}): ${hint}`);
  }
}

const vectorFailed = (what: string) => new RegExp(`Program ${PROGRAM_ID.toBase58()} failed: ${what}`);
const NOT_ADVANCED = vectorFailed("custom program error: 0x1");
const EXPIRED = vectorFailed("custom program error: 0x9");
const BAD_SIG = vectorFailed("missing required signature");
const NO_SIGNER = /signature verification|missing.*signature|unknown signer|Signature.*fail/i;

const sol = (lamports: bigint | number) => (Number(lamports) / LAMPORTS_PER_SOL).toFixed(6);
const balance = async (pk: PublicKey) => BigInt(await conn.getBalance(pk));

async function main() {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) throw new Error("Refusing to run on mainnet");
  console.log(`RPC ${RPC}  program ${PROGRAM_ID.toBase58()}  genesis ${genesis.slice(0, 8)}…`);

  const program = await conn.getAccountInfo(PROGRAM_ID);
  if (!program?.executable) throw new Error(`Vector is not deployed at ${PROGRAM_ID.toBase58()} on this cluster`);

  const payer = await loadSolanaKey("deployer");
  const cluster = genesis.slice(0, 8);
  const owner = loadFalconKey(`falcon-${cluster}.hex`);
  const thief = falcon512Keygen(); // a Falcon key that does not own the vault
  const receiver = (await Keypair.generate()).publicKey;
  const other = (await Keypair.generate()).publicKey;

  const [vector] = findVectorPda(FALCON512, owner.publicKey);
  const [vault] = findSystemPda(vector);
  console.log(`payer ${payer.publicKey.toBase58()}  ${sol(await balance(payer.publicKey))} SOL`);
  console.log(`vector account ${vector.toBase58()}`);
  console.log(`vault (system PDA, receives fees) ${vault.toBase58()}`);

  // 1. Register the Falcon key.
  if (!(await conn.getAccountInfo(vector))) {
    const r = await send([createInitializeFalcon512(payer.publicKey, owner.publicKey)], payer);
    log("register Falcon-512 key", true, `tx ${r.size} B, ${r.cu} CU, ${r.sig}`);
  } else {
    log("register Falcon-512 key", true, "already registered");
  }

  // 2. Fees come in: an ordinary transfer to the vault address.
  const inflow = 50_000_000n; // 0.05 SOL
  {
    const r = await send(
      [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vault, lamports: inflow })],
      payer,
    );
    log("fees in: transfer to vault", true, `vault now ${sol(await balance(vault))} SOL, ${r.sig}`);
  }

  const slot = BigInt(await conn.getSlot("confirmed"));
  const validUntil = slot + 150n; // about a minute
  const amount = 10_000_000n; // 0.01 SOL
  const transfer = (to: PublicKey) =>
    SystemProgram.transfer({ fromPubkey: vault, toPubkey: to, lamports: amount });

  // 4a. The payer's Ed25519 key alone cannot move vault funds: no Advance.
  await mustFail(
    "attack: passthrough without a Falcon signature",
    [createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(other)])],
    payer,
    NOT_ADVANCED,
  );
  // 4a'. Nor a plain transfer from the vault address (nobody holds its key).
  await mustFail("attack: plain transfer from the vault", [transfer(other)], payer, NO_SIGNER);

  // 4b. Another Falcon key signs for our vault.
  {
    const nonce = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
    const pass = createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(other)]);
    const forged = signAdvanceInstructionFalcon512(
      { secretKey: thief.secretKey, publicKey: owner.publicKey },
      nonce, [], [pass], payer.publicKey, validUntil,
    );
    await mustFail("attack: signed by another Falcon key", [forged, pass], payer, BAD_SIG);
  }

  // 4c. Expired signature (valid_until already past).
  {
    const nonce = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
    const pass = createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(receiver)]);
    const adv = signAdvanceInstructionFalcon512(owner, nonce, [], [pass], payer.publicKey, slot - 1n);
    await mustFail("attack: expired signature", [adv, pass], payer, EXPIRED);
  }

  // 3. The real withdrawal, signed by the vault's Falcon key.
  const nonce = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
  const pass = createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(receiver)]);
  const adv = signAdvanceInstructionFalcon512(owner, nonce, [], [pass], payer.publicKey, validUntil);

  // 4d. Same signature, receiver swapped after signing.
  {
    const swapped = createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(other)]);
    await mustFail("attack: receiver swapped after signing", [adv, swapped], payer, BAD_SIG);
  }

  const before = await balance(vault);
  const r = await send([adv, pass], payer);
  const got = await balance(receiver);
  log(
    "withdraw with Falcon-512 signature",
    got === amount,
    `receiver got ${sol(got)} SOL, vault ${sol(before)} → ${sol(await balance(vault))}, tx ${r.size} B, ${r.cu} CU, ${r.sig}`,
  );
  const expected = advanceVectorDigest(FALCON512, nonce, owner.publicKey, [], [pass], payer.publicKey, validUntil);
  const now = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
  log("nonce advanced to the signed digest", Buffer.from(now).equals(Buffer.from(expected)), "");

  // 4e. Replay the exact same signed instructions.
  await mustFail("attack: replay of the withdrawal", [adv, pass], payer, BAD_SIG);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  writeFileSync(
    new URL(`../poc-result-${cluster}.json`, import.meta.url),
    JSON.stringify({ rpc: RPC, program: PROGRAM_ID.toBase58(), vector: vector.toBase58(), vault: vault.toBase58(), at: new Date().toISOString(), results }, null, 2),
  );
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
