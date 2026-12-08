/**
 * Quantum Vault: extended test suite of the vault itself (localnet only).
 *
 * Every case uses its own fresh Falcon-512 key, so its vector account, nonce
 * and vault start clean. An attack passes only when it is refused by the
 * exact program and error it targets (see `mustFail`); a success case checks
 * balances and the nonce, not just "no error".
 *
 * Case ids follow the test plan (suite/README.md, "Extended tests").
 * The pump.fun cases (distribution, graduation, v3 sweep) are in pump-fees.ts
 * and pump-suite.ts.
 *
 * Env: QV_RPC (default http://127.0.0.1:8899), QV_KEYS_DIR. Refuses mainnet.
 */
import { readFileSync, writeFileSync } from "node:fs";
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
  NEVER_EXPIRES,
  NONCE_ACCOUNT_LEN,
  PROGRAM_ID,
  advanceMessage,
  advanceVectorDigest,
  createAdvanceInstruction,
  createCloseSubinstruction,
  createInitializeFalcon512,
  createInitializeNonceInstruction,
  createMultiAdvanceInstruction,
  createMultiPassthroughInstruction,
  createPassthroughInstruction,
  createSystemPassthroughInstruction,
  createV1Transaction,
  createWithdrawSubinstruction,
  falcon512Keygen,
  fetchNonceAccount,
  fetchVectorAccount,
  findSystemPda,
  findVectorPda,
  revocationDigest,
  signAdvanceInstructionFalcon512,
  signDigestFalcon512,
  signedNonce,
  signerDigest,
  type Falcon512Keypair,
} from "../vendor/vector-sdk/src/index.js";

const RPC = process.env.QV_RPC ?? "http://127.0.0.1:8899";
const KEYS = process.env.QV_KEYS_DIR ?? join(homedir(), "qv", "keys");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const SYSTEM = "11111111111111111111111111111111";

const conn = new Connection(RPC, "confirmed");
const results: { id: string; step: string; ok: boolean; detail: string }[] = [];
let current = "";
const log = (step: string, ok: boolean, detail = "") => {
  results.push({ id: current, step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${current}  ${step}${detail ? `  ${detail}` : ""}`);
};
const sol = (l: bigint | number) => (Number(l) / LAMPORTS_PER_SOL).toFixed(6);
const balance = async (pk: PublicKey) => BigInt(await conn.getBalance(pk));
const slotNow = async () => BigInt(await conn.getSlot("confirmed"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let payer: Keypair;
let rentMin = 0n;

async function send(ixs: TransactionInstruction[], feePayer: Keypair = payer, extra: Keypair[] = []) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = createV1Transaction({ feePayer: feePayer.publicKey, instructions: ixs, recentBlockhash: blockhash });
  await tx.sign([feePayer, ...extra]);
  const size = tx.serialize().length;
  let sig: string;
  try {
    sig = await conn.sendTransaction(tx);
  } catch (e) {
    const x = e as { logs?: string[]; getLogs?: (c: unknown) => Promise<string[]> };
    const logs = x.logs ?? (await x.getLogs?.(conn).catch(() => undefined)) ?? [];
    // The runtime's own refusals (e.g. InsufficientFundsForRent) are only in the error object.
    const sim = await conn.simulateTransaction(tx, { sigVerify: false } as never).catch(() => null);
    const txErr = sim?.value?.err as { InsufficientFundsForRent?: { account_index: number } } | null | undefined;
    const idx = txErr?.InsufficientFundsForRent?.account_index;
    const acct = idx === undefined ? "" : ` rentacct=${tx.message.staticAccountKeys[idx]?.toBase58()}`;
    const err = txErr ? ` txerr=${JSON.stringify(txErr, (_k, v) => (typeof v === "bigint" ? Number(v) : v))}${acct}` : "";
    throw new Error(`${e instanceof Error ? e.message : String(e)}${err} ${logs.join(" ")}`);
  }
  const { value } = await conn.confirmTransaction(sig, "confirmed");
  if (value.err) throw new Error(`${sig} failed: ${JSON.stringify(value.err)}`);
  const info = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 } as never);
  const cu = (info as { meta?: { computeUnitsConsumed?: number } } | null)?.meta?.computeUnitsConsumed;
  return { sig, size, cu };
}

/** Must succeed; logs FAIL with the reason if it does not. */
async function mustPass(step: string, ixs: TransactionInstruction[], feePayer?: Keypair, extra?: Keypair[]) {
  try {
    const r = await send(ixs, feePayer, extra);
    return r;
  } catch (e) {
    log(step, false, `unexpected error: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`);
    return null;
  }
}

/** The bundle WOULD land now (simulation, nothing sent): the positive control of an attack. */
async function wouldLand(step: string, ixs: TransactionInstruction[], feePayer: Keypair = payer) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = createV1Transaction({ feePayer: feePayer.publicKey, instructions: ixs, recentBlockhash: blockhash });
  await tx.sign([feePayer]);
  const sim = await conn.simulateTransaction(tx, { sigVerify: false } as never);
  log(`control: ${step} would land`, !sim.value.err, sim.value.err ? JSON.stringify(sim.value.err) : "");
}

/** Must be refused, and the error text (message + logs) must match `expect`. */
async function mustFail(step: string, ixs: TransactionInstruction[], expect: RegExp, feePayer?: Keypair, extra?: Keypair[]) {
  try {
    const r = await send(ixs, feePayer, extra);
    log(step, false, `went through! ${r.sig}`);
    return false;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint =
      msg.match(/Program \w+ failed: [^"\]]+?(?= Program|$)/)?.[0] ??
      msg.match(/txerr=\S+/)?.[0] ??
      msg.split("\n")[0].slice(0, 200);
    // A program-pinned expectation must match the FIRST program that failed, so an
    // error raised inside a CPI and passed up by Vector does not count as Vector's.
    const logsPart = msg.includes("Logs:") ? msg.slice(msg.indexOf("Logs:")) : msg;
    const first = logsPart.match(/Program \w+ failed: [^"\]\n]*/)?.[0] ?? "";
    const ok = expect.source.startsWith("Program ") ? expect.test(first) : expect.test(msg);
    log(step, ok, ok ? `refused: ${hint}` : `failed for another reason (wanted ${expect}): ${msg.slice(0, 500)}`);
    return ok;
  }
}

const vectorFailed = (what: string) => new RegExp(`Program ${PROGRAM_ID.toBase58()} failed: ${what}`, "i");
const NOT_ADVANCED = vectorFailed("custom program error: 0x1\\b");
const FOREIGN_NONCE = vectorFailed("custom program error: 0x5\\b");
const FRESH_NONCE = vectorFailed("custom program error: 0x7\\b");
const BAD_SIG = vectorFailed("missing required signature");
const INVALID_OWNER = vectorFailed("invalid account owner");
const ALREADY_INIT = vectorFailed("instruction requires an uninitialized account"); // ProgramError::AccountAlreadyInitialized
const SYS_NEGATIVE = new RegExp(`Program ${SYSTEM} failed: custom program error: 0x1\\b`);
const NO_RENT = (acct: PublicKey) => new RegExp(`InsufficientFundsForRent.* rentacct=${acct.toBase58()}`);
const TOKEN_OWNER_MISMATCH = new RegExp(`Program ${TOKEN.toBase58()} failed: custom program error: 0x4\\b`);

// ── Helpers ──────────────────────────────────────────────────────────

type Vault = { kp: Falcon512Keypair; id: Uint8Array; vector: PublicKey; vault: PublicKey };

function vaultOf(kp: Falcon512Keypair): Vault {
  const [vector] = findVectorPda(FALCON512, kp.publicKey);
  return { kp, id: kp.publicKey, vector, vault: findSystemPda(vector)[0] };
}

/** Fresh Falcon key, registered, with `fund` lamports in its vault (0 = none). */
async function newVault(fund: bigint, register = true): Promise<Vault> {
  const v = vaultOf(falcon512Keygen());
  if (register) await send([createInitializeFalcon512(payer.publicKey, v.id)]);
  if (fund > 0n) await send([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: v.vault, lamports: fund })]);
  return v;
}

const nonceOf = async (v: Vault) => (await fetchVectorAccount(conn, FALCON512, v.id)).nonce;
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const pay = (from: PublicKey, to: PublicKey, lamports: bigint) =>
  SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });

/** A signed vault withdrawal: [...pre, advance, passthrough(system: transfer)]. */
async function signedWithdrawal(
  v: Vault,
  to: PublicKey,
  lamports: bigint,
  o: { nonce?: Uint8Array; feePayer?: PublicKey; validUntil?: bigint; pre?: TransactionInstruction[]; post?: TransactionInstruction[] } = {},
) {
  const nonce = o.nonce ?? (await nonceOf(v));
  const validUntil = o.validUntil ?? (await slotNow()) + 150n;
  const feePayer = o.feePayer ?? payer.publicKey;
  const pass = createSystemPassthroughInstruction(FALCON512, v.id, [pay(v.vault, to, lamports)]);
  const pre = o.pre ?? [];
  const post = [pass, ...(o.post ?? [])];
  const adv = signAdvanceInstructionFalcon512(v.kp, nonce, pre, post, feePayer, validUntil);
  const digest = advanceVectorDigest(FALCON512, nonce, v.id, pre, post, feePayer, validUntil);
  return { adv, pass, ixs: [...pre, adv, ...post], digest, nonce, validUntil };
}

/** Advance + passthrough signing as the vector account itself. */
async function signedVectorCall(v: Vault, subIxs: TransactionInstruction[], nonce?: Uint8Array) {
  const n = nonce ?? (await nonceOf(v));
  const validUntil = (await slotNow()) + 150n;
  const pass = createPassthroughInstruction(FALCON512, v.id, subIxs);
  const adv = signAdvanceInstructionFalcon512(v.kp, n, [], [pass], payer.publicKey, validUntil);
  return [adv, pass];
}

async function newStranger(lamports = LAMPORTS_PER_SOL): Promise<Keypair> {
  const k = await Keypair.generate();
  await send([pay(payer.publicKey, k.publicKey, BigInt(lamports))]);
  return k;
}
const newAddress = async () => (await Keypair.generate()).publicKey;

async function waitSlots(n: number) {
  const start = await slotNow();
  while ((await slotNow()) < start + BigInt(n)) await sleep(200);
}

async function run(id: string, title: string, fn: () => Promise<void>) {
  current = id;
  console.log(`\n── ${id} ${title}`);
  try {
    await fn();
  } catch (e) {
    log("case crashed", false, (e instanceof Error ? e.message : String(e)).slice(0, 500));
  }
}

// ── Cases ────────────────────────────────────────────────────────────

async function main() {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) throw new Error("Refusing to run on mainnet");
  if (!(await conn.getAccountInfo(PROGRAM_ID))?.executable) throw new Error(`Vector is not deployed at ${PROGRAM_ID.toBase58()}`);
  payer = await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEYS, "deployer.json"), "utf8")) as number[]));
  rentMin = BigInt(await conn.getMinimumBalanceForRentExemption(0));
  console.log(`RPC ${RPC}  program ${PROGRAM_ID.toBase58()}  genesis ${genesis.slice(0, 8)}…  rentMin ${rentMin}`);

  const SOL = BigInt(LAMPORTS_PER_SOL);

  await run("QV-02", "five full withdrawals (all but the rent reserve) with mixed inflows", async () => {
    const v = await newVault(rentMin);
    const to = await newAddress();
    const inflows = [10_000_000n, 1n, 123_456_789n, 5_000n, 77_777_777n];
    let total = 0n;
    for (const [i, inflow] of inflows.entries()) {
      await send([pay(payer.publicKey, v.vault, inflow)]);
      total += inflow;
      const w = await signedWithdrawal(v, to, (await balance(v.vault)) - rentMin);
      const r = await mustPass(`round ${i + 1}`, w.ixs);
      if (!r) return;
      const left = await balance(v.vault);
      const nonceOk = sameBytes(await nonceOf(v), w.digest);
      log(`round ${i + 1}: vault back to rentMin, nonce = digest`, left === rentMin && nonceOk, `vault ${left}, ${r.cu} CU, ${r.size} B`);
    }
    const got = await balance(to);
    log("receiver got the sum of all inflows", got === total, `${got} vs ${total}`);
  });

  await run("QV-03", "withdraw 1 lamport too much (vault would sit under rent)", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const to = await newAddress();
    const x = (await balance(v.vault)) - rentMin;
    const n0 = await nonceOf(v);
    const bad = await signedWithdrawal(v, to, x + 1n, { nonce: n0 });
    await mustFail("X + 1 refused by the rent rule", bad.ixs, NO_RENT(v.vault));
    log("nonce, vault and receiver unchanged", sameBytes(await nonceOf(v), n0) && (await balance(v.vault)) === rentMin + x && (await balance(to)) === 0n);
    const good = await signedWithdrawal(v, to, x, { nonce: n0 });
    if (await mustPass("exactly X over the same nonce", good.ixs)) log("exactly X over the same nonce lands", (await balance(to)) === x);
  });

  await run("QV-04", "withdraw more than the vault holds; the signature stays pending", async () => {
    const v = await newVault(rentMin + 20_000_000n);
    const to = await newAddress();
    const n0 = await nonceOf(v);
    const amount = 50_000_000n;
    const w = await signedWithdrawal(v, to, amount, { nonce: n0 });
    await mustFail("refused by the System program (not Vector)", w.ixs, SYS_NEGATIVE);
    log("nonce unchanged after the failed withdrawal", sameBytes(await nonceOf(v), n0));
    // Documents a risk: the same signed bundle lands once the vault holds enough.
    await send([pay(payer.publicKey, v.vault, 100_000_000n)]);
    const r = await mustPass("same signed bundle after a refill", w.ixs);
    log("pending signature executes later (UI must use a short valid_until)", !!r && (await balance(to)) === amount);
  });

  await run("QV-R1", "revocation: an Advance alone cancels a pending signed withdrawal", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const to = await newAddress();
    const n0 = await nonceOf(v);
    const pending = await signedWithdrawal(v, to, 10_000_000n, { nonce: n0, validUntil: NEVER_EXPIRES });
    const revoke = createAdvanceInstruction(FALCON512, v.id, signDigestFalcon512(v.kp, revocationDigest(FALCON512, n0, v.id)));
    await wouldLand("the pending withdrawal (never-expiring)", pending.ixs);
    const r = await mustPass("revocation lands", [revoke]);
    log("revocation moved the nonce", !!r && sameBytes(await nonceOf(v), revocationDigest(FALCON512, n0, v.id)));
    await mustFail("revoked withdrawal refused", pending.ixs, BAD_SIG);
    log("receiver got nothing", (await balance(to)) === 0n);
  });

  await run("QV-A1", "attacker's own valid Advance cannot authorize our passthrough", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const attacker = await newVault(0n);
    const loot = await newAddress();
    const pass = createSystemPassthroughInstruction(FALCON512, v.id, [pay(v.vault, loot, 10_000_000n)]);
    const vu = (await slotNow()) + 150n;
    const own = signAdvanceInstructionFalcon512(attacker.kp, await nonceOf(attacker), [], [pass], payer.publicKey, vu);
    await mustFail("attacker's Advance + our passthrough", [own, pass], NOT_ADVANCED);
    // Advance listing both: the attacker signs both slots.
    const signers = [{ scheme: FALCON512, identity: attacker.id }, { scheme: FALCON512, identity: v.id }];
    const msg = advanceMessage(signers, [], [pass], payer.publicKey, vu);
    const sigA = signDigestFalcon512(attacker.kp, signerDigest(msg, await nonceOf(attacker), attacker.vector));
    const sigV = signDigestFalcon512(attacker.kp, signerDigest(msg, await nonceOf(v), v.vector));
    const multi = createMultiAdvanceInstruction(
      [{ ...signers[0], signature: sigA }, { ...signers[1], signature: sigV }], vu);
    await mustFail("multi-Advance listing our vector, signed by the attacker", [multi, pass], BAD_SIG);
    log("vault untouched", (await balance(v.vault)) === rentMin + 50_000_000n && (await balance(loot)) === 0n);
  });

  await run("QV-T1", "tampering after signing breaks the signature; signed extras work", async () => {
    const v = await newVault(rentMin + 100_000_000n);
    const to = await newAddress();
    const other = await newAddress();
    const w = await signedWithdrawal(v, to, 10_000_000n);
    await wouldLand("the untampered withdrawal", w.ixs);
    await mustFail("transfer appended after the passthrough", [...w.ixs, pay(payer.publicKey, other, 1_000n)], BAD_SIG);
    await mustFail("instruction prepended before the advance", [pay(payer.publicKey, other, 1_000n), ...w.ixs], BAD_SIG);
    const data = Uint8Array.from(w.adv.data);
    new DataView(data.buffer).setBigUint64(1, w.validUntil + 10_000n, true);
    const extended = new TransactionInstruction({ programId: w.adv.programId, keys: w.adv.keys, data });
    await mustFail("valid_until overwritten in the advance", [extended, w.pass], BAD_SIG);
    const flipped = new TransactionInstruction({
      programId: w.pass.programId,
      keys: w.pass.keys.map((k, i) => (i === w.pass.keys.length - 1 ? { ...k, isWritable: !k.isWritable } : k)),
      data: w.pass.data,
    });
    await mustFail("account flag flipped in the passthrough", [w.adv, flipped], BAD_SIG);
    log("nothing moved by the tampered bundles", (await balance(to)) === 0n && (await balance(other)) === 0n);
    // Positive controls.
    const pre = await signedWithdrawal(v, to, 10_000_000n, { pre: [pay(payer.publicKey, other, 1_000_000n)] });
    if (await mustPass("extra instruction signed before the advance", pre.ixs))
      log("signed pre-instruction lands, nonce = digest", sameBytes(await nonceOf(v), pre.digest));
    const second = createSystemPassthroughInstruction(FALCON512, v.id, [pay(v.vault, other, 5_000_000n)]);
    const two = await signedWithdrawal(v, to, 5_000_000n, { post: [second] });
    if (await mustPass("two passthroughs signed together", two.ixs))
      log("both passthroughs paid", (await balance(to)) === 15_000_000n && (await balance(other)) === 6_000_000n);
  });

  await run("QV-T2", "Close / Withdraw sent top-level (not via passthrough)", async () => {
    const v = await newVault(rentMin);
    const thief = await newAddress();
    await mustFail("top-level Close", [createCloseSubinstruction(FALCON512, v.id, thief)], BAD_SIG);
    await mustFail("top-level Withdraw", [createWithdrawSubinstruction(FALCON512, v.id, thief, 1_000n)], BAD_SIG);
    log("vector account still there", !!(await conn.getAccountInfo(v.vector)));
  });

  await run("QV-12", "anyone can send SOL to the vault; dust to an empty vault is refused", async () => {
    const v = await newVault(0n);
    const stranger = await newStranger();
    await mustFail("1,000 lamports to an empty vault", [pay(stranger.publicKey, v.vault, 1_000n)], NO_RENT(v.vault), stranger);
    await mustPass("rentMin to the vault", [pay(stranger.publicKey, v.vault, rentMin)], stranger);
    await mustPass("1 lamport to a funded vault", [pay(stranger.publicKey, v.vault, 1n)], stranger);
    const to = await newAddress();
    // A receiver must also stay rent-exempt: send it rentMin first.
    await send([pay(payer.publicKey, to, rentMin)]);
    const w = await signedWithdrawal(v, to, 1n);
    if (await mustPass("withdraw the 1 lamport above rent", w.ixs))
      log("receiver got exactly 1 lamport", (await balance(to)) === rentMin + 1n && (await balance(v.vault)) === rentMin);
  });

  await run("QV-13", "Close the vector account: vault locked until re-initialized, old signatures dead", async () => {
    const v = await newVault(rentMin + 100_000_000n);
    const to = await newAddress();
    const closeTo = await newAddress();
    const n0 = await nonceOf(v);
    const old = await signedWithdrawal(v, to, 10_000_000n, { nonce: n0, validUntil: NEVER_EXPIRES });
    await wouldLand("the pre-close withdrawal (never-expiring)", old.ixs);
    const vecLamports = await balance(v.vector);
    const r = await mustPass("close via passthrough", await signedVectorCall(v, [createCloseSubinstruction(FALCON512, v.id, closeTo)], n0));
    if (!r) return;
    log("vector gone, its lamports went to closeTo, vault kept its SOL",
      !(await conn.getAccountInfo(v.vector)) && (await balance(closeTo)) === vecLamports && (await balance(v.vault)) === rentMin + 100_000_000n);
    const w = await signedWithdrawal(v, to, 10_000_000n, { nonce: n0 });
    await mustFail("withdrawal while closed", w.ixs, INVALID_OWNER);
    await waitSlots(1);
    const stranger = await newStranger();
    await mustPass("stranger re-initializes the same key", [createInitializeFalcon512(stranger.publicKey, v.id)], stranger);
    const n1 = await nonceOf(v);
    log("same PDA, new nonce", !sameBytes(n1, n0));
    await mustFail("pre-close signature replayed", old.ixs, BAD_SIG);
    const fresh = await signedWithdrawal(v, to, 100_000_000n);
    if (await mustPass("fresh withdrawal after re-init", fresh.ixs))
      log("vault fully recovered", (await balance(to)) === 100_000_000n && (await balance(v.vault)) === rentMin);
  });

  await run("QV-15", "Withdraw (disc 3) of the vector account's own lamports", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const to = await newAddress();
    const L = await balance(v.vector);
    await mustFail("withdraw L - 1 (leaves it under rent)", await signedVectorCall(v, [createWithdrawSubinstruction(FALCON512, v.id, to, L - 1n)]), NO_RENT(v.vector));
    const r = await mustPass("withdraw all L", await signedVectorCall(v, [createWithdrawSubinstruction(FALCON512, v.id, to, L)]));
    log("withdraw-all deletes the vector account (a Close without the FreshVector guard)", !!r && !(await conn.getAccountInfo(v.vector)) && (await balance(to)) === L);
    const w = await signedWithdrawal(v, to, 10_000_000n, { nonce: new Uint8Array(32) });
    await mustFail("vault withdrawal while the vector is gone", w.ixs, INVALID_OWNER);
    await waitSlots(1);
    await mustPass("re-initialize", [createInitializeFalcon512(payer.publicKey, v.id)]);
    const back = await signedWithdrawal(v, to, 50_000_000n);
    if (await mustPass("vault withdrawal after re-init", back.ixs)) log("vault recovered", (await balance(v.vault)) === rentMin);
  });

  await run("QV-16", "SOL sent to the vector PDA by mistake is recovered down to its rent", async () => {
    const v = await newVault(0n);
    const to = await newAddress();
    const L0 = await balance(v.vector);
    await send([pay(payer.publicKey, v.vector, 30_000_000n)]);
    const r = await mustPass("withdraw the extra from the vector account", await signedVectorCall(v, [createWithdrawSubinstruction(FALCON512, v.id, to, 30_000_000n)]));
    log("receiver got it, vector still rent-exempt and usable", !!r && (await balance(to)) === 30_000_000n && (await balance(v.vector)) === L0);
  });

  await run("QV-17", "the fee payer is not bound: anyone can relay, funds go to the signed receiver", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const to = await newAddress();
    const w = await signedWithdrawal(v, to, 10_000_000n);
    const relay = await newStranger();
    if (await mustPass("relayed by a stranger", w.ixs, relay)) log("signed receiver got the funds", (await balance(to)) === 10_000_000n);
    // When the fee payer is also an account of the passthrough, its signer flag is signed.
    const w2 = await signedWithdrawal(v, payer.publicKey, 10_000_000n);
    await mustFail("receiver = fee payer, relayed by another payer", w2.ixs, BAD_SIG, relay);
    const before = await balance(v.vault);
    if (await mustPass("the same bundle paid by the signing fee payer", w2.ixs))
      log("control: it lands with its own fee payer", before - (await balance(v.vault)) === 10_000_000n);
  });

  await run("QV-19", "two withdrawals over the same nonce: only the first lands", async () => {
    const v = await newVault(rentMin + 50_000_000n);
    const [r1, r2] = [await newAddress(), await newAddress()];
    const n0 = await nonceOf(v);
    const w1 = await signedWithdrawal(v, r1, 10_000_000n, { nonce: n0 });
    const w2 = await signedWithdrawal(v, r2, 10_000_000n, { nonce: n0 });
    await wouldLand("W2 before W1 lands", w2.ixs);
    await mustPass("W1", w1.ixs);
    await mustFail("W2 over the old nonce", w2.ixs, BAD_SIG);
    const w2b = await signedWithdrawal(v, r2, 10_000_000n);
    await mustPass("W2 re-signed", w2b.ixs);
    log("R1 and R2 got exactly one payment each", (await balance(r1)) === 10_000_000n && (await balance(r2)) === 10_000_000n);
  });

  await run("QV-20", "nonce accounts: parallel withdrawals, FreshNonce, ForeignNonce, cancel", async () => {
    const v = await newVault(rentMin + 100_000_000n);
    const nonceRent = BigInt(await conn.getMinimumBalanceForRentExemption(NONCE_ACCOUNT_LEN));
    const createNonce = (k: Keypair, vec: PublicKey) => [
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: k.publicKey, lamports: nonceRent, space: NONCE_ACCOUNT_LEN, programId: PROGRAM_ID }),
      createInitializeNonceInstruction(k.publicKey, vec),
    ];
    const signViaNonce = async (vt: Vault, nonceAcc: PublicKey, to: PublicKey, lamports: bigint, signerKp = vt.kp) => {
      const vu = (await slotNow()) + 150n;
      const pass = createSystemPassthroughInstruction(FALCON512, vt.id, [pay(vt.vault, to, lamports)]);
      const signer = { scheme: FALCON512, identity: vt.id, nonceAccount: nonceAcc };
      const msg = advanceMessage([signer], [], [pass], payer.publicKey, vu);
      const signed = signedNonce((await fetchNonceAccount(conn, nonceAcc)).nonce, await nonceOf(vt));
      const sig = signDigestFalcon512(signerKp, signerDigest(msg, signed, vt.vector));
      return [createMultiAdvanceInstruction([{ ...signer, signature: sig }], vu), pass];
    };
    // FreshNonce: the nonce account created in the same transaction as the Advance.
    const fresh = await Keypair.generate();
    const dummy = createMultiAdvanceInstruction(
      [{ scheme: FALCON512, identity: v.id, nonceAccount: fresh.publicKey, signature: new Uint8Array(FALCON512.signatureLen) }]);
    await mustFail("Advance over a nonce account created in this slot", [...createNonce(fresh, v.vector), dummy], FRESH_NONCE, payer, [fresh]);
    const [a, b] = [await Keypair.generate(), await Keypair.generate()];
    await mustPass("create nonce accounts A and B", [...createNonce(a, v.vector), ...createNonce(b, v.vector)], payer, [a, b]);
    await waitSlots(1);
    const [ra, rb] = [await newAddress(), await newAddress()];
    const wa = await signViaNonce(v, a.publicKey, ra, 10_000_000n);
    const wb = await signViaNonce(v, b.publicKey, rb, 10_000_000n);
    await mustPass("W_b (nonce B) first", wb);
    await mustPass("W_a (nonce A) second", wa);
    log("both parallel withdrawals landed", (await balance(ra)) === 10_000_000n && (await balance(rb)) === 10_000_000n);
    const rc = await newAddress();
    const wc = await signViaNonce(v, a.publicKey, rc, 10_000_000n);
    await wouldLand("W_c before the vector nonce moves", wc);
    await mustPass("ordinary withdrawal over the vector's own nonce", (await signedWithdrawal(v, ra, 1_000_000n)).ixs);
    await mustFail("W_c (signed before the vector nonce moved)", wc, BAD_SIG);
    const other = await newVault(rentMin + 10_000_000n);
    // Validly signed by `other`'s key, but over v's nonce account A.
    await mustFail("Advance listing another vector's nonce account", await signViaNonce(other, a.publicKey, rc, 1_000_000n), FOREIGN_NONCE);
    log("rc got nothing", (await balance(rc)) === 0n);
  });

  await run("QV-21", "vault funded before the Falcon key is registered", async () => {
    const v = await newVault(rentMin + 40_000_000n, false);
    const to = await newAddress();
    const early = await signedWithdrawal(v, to, 40_000_000n, { nonce: new Uint8Array(32) });
    await mustFail("withdrawal before Initialize", early.ixs, INVALID_OWNER);
    await mustPass("Initialize after funding", [createInitializeFalcon512(payer.publicKey, v.id)]);
    const w = await signedWithdrawal(v, to, 40_000_000n);
    if (await mustPass("withdraw everything above rent", w.ixs)) log("full amount out", (await balance(to)) === 40_000_000n);
  });

  await run("QV-22", "WSOL held by the vault moves with a token passthrough", async () => {
    const v = await newVault(rentMin);
    const to = await newAddress();
    const tokRent = BigInt(await conn.getMinimumBalanceForRentExemption(165));
    const amount = 25_000_000n;
    const tokenAccount = (k: Keypair, owner: PublicKey, extra: bigint) => [
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: k.publicKey, lamports: tokRent + extra, space: 165, programId: TOKEN }),
      new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: k.publicKey, isSigner: false, isWritable: true }, { pubkey: NATIVE_MINT, isSigner: false, isWritable: false }], data: Buffer.concat([Buffer.from([18]), Buffer.from(owner.toBytes())]) }),
      new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: k.publicKey, isSigner: false, isWritable: true }], data: Buffer.from([17]) }),
    ];
    const [vt, rt] = [await Keypair.generate(), await Keypair.generate()];
    await send([...tokenAccount(vt, v.vault, amount), ...tokenAccount(rt, to, 0n)], payer, [vt, rt]);
    const transfer = (authority: PublicKey) => {
      const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(amount, 1);
      return new TransactionInstruction({ programId: TOKEN, data, keys: [
        { pubkey: vt.publicKey, isSigner: false, isWritable: true },
        { pubkey: rt.publicKey, isSigner: false, isWritable: true },
        { pubkey: authority, isSigner: true, isWritable: false }] });
    };
    const close = new TransactionInstruction({ programId: TOKEN, data: Buffer.from([9]), keys: [
      { pubkey: vt.publicKey, isSigner: false, isWritable: true },
      { pubkey: v.vault, isSigner: false, isWritable: true },
      { pubkey: v.vault, isSigner: true, isWritable: false }] });
    // Wrong signer: the vector account, not the vault, as the token authority.
    await mustFail("token transfer signed as the vector account", await signedVectorCall(v, [transfer(v.vector)]), TOKEN_OWNER_MISMATCH);
    const n = await nonceOf(v);
    const vu = (await slotNow()) + 150n;
    const pass = createMultiPassthroughInstruction([{ scheme: FALCON512, identity: v.id, system: true }], [transfer(v.vault), close]);
    const adv = signAdvanceInstructionFalcon512(v.kp, n, [], [pass], payer.publicKey, vu);
    const r = await mustPass("token transfer + close as the vault", [adv, pass]);
    if (!r) return;
    const rtInfo = await conn.getAccountInfo(rt.publicKey);
    const got = rtInfo ? Buffer.from(rtInfo.data).readBigUInt64LE(64) : -1n;
    log("tokens arrived, vault ATA closed, its rent back in the vault",
      got === amount && !(await conn.getAccountInfo(vt.publicKey)) && (await balance(v.vault)) === rentMin + tokRent, `${r.size} B, ${r.cu} CU`);
  });

  await run("QV-23", "re-sending Initialize for an existing key is refused", async () => {
    const v = await newVault(rentMin + 1_000_000n);
    const n0 = await nonceOf(v);
    const stranger = await newStranger();
    await mustFail("stranger re-initializes", [createInitializeFalcon512(stranger.publicKey, v.id)], ALREADY_INIT, stranger);
    log("nonce and vault unchanged", sameBytes(await nonceOf(v), n0) && (await balance(v.vault)) === rentMin + 1_000_000n);
  });

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`FAIL ${f.id} ${f.step}: ${f.detail}`);
  writeFileSync(
    new URL(`../vault-suite-result-${genesis.slice(0, 8)}.json`, import.meta.url),
    JSON.stringify({ rpc: RPC, program: PROGRAM_ID.toBase58(), at: new Date().toISOString(), results }, null, 2),
  );
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
