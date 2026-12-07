/**
 * pump.fun creator fees → Falcon vault, end to end (localnet / devnet only).
 *
 * Runs against a local validator that has the real pump.fun programs cloned
 * from mainnet-beta (setup/localnet-pump.sh) and our Vector build. Fake SOL
 * only: the payer is funded by the validator's --mint.
 *
 * Flow
 *   1. Register the vault's Falcon-512 key (Vector) → vault = its system PDA.
 *   2. Create a pump.fun coin (create_v2 + first buy), creator = payer.
 *   3. Fee sharing: create_fee_sharing_config, then update_fee_shares with
 *      100 % to the vault. The creator's Ed25519 key then tries to take the
 *      fees back: it must be refused.
 *   4. A separate trader buys and sells, so creator fees accrue.
 *   5. distribute_creator_fees (permissionless) pays them into the vault.
 *   6. Withdraw exactly what came in, with a Falcon signature. Attacks on the
 *      vault (Ed25519 only, replay) must fail.
 *
 * Env: QV_RPC (default http://127.0.0.1:8899), QV_KEYS_DIR, QV_PROGRAM_ID.
 * Refuses mainnet by genesis hash.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import BN from "bn.js";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  OnlinePumpSdk,
  PUMP_PROGRAM_ID,
  PUMP_SDK,
  creatorVaultPda,
  feeSharingConfigPda,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
} from "@pump-fun/pump-sdk";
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
import { pk1, pk3, web3v1 } from "./web3v1.js";

const RPC = process.env.QV_RPC ?? "http://127.0.0.1:8899";
const KEYS = process.env.QV_KEYS_DIR ?? join(homedir(), "qv", "keys");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const WSOL = new web3v1.PublicKey("So11111111111111111111111111111111111111112");
const SLIPPAGE_PCT = 10;

const conn = new Connection(RPC, "confirmed");
const conn1 = new web3v1.Connection(RPC, "confirmed");
const sdk = new OnlinePumpSdk(conn1 as never);

const results: { step: string; ok: boolean; detail: string }[] = [];
const log = (step: string, ok: boolean, detail: string) => {
  results.push({ step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}  ${detail}`);
};
const sol = (lamports: bigint | number | BN) => (Number(lamports.toString()) / LAMPORTS_PER_SOL).toFixed(6);
const balance = async (pk: { toBase58(): string }) => BigInt(await conn.getBalance(pk3(pk)));

function errHint(e: unknown) {
  const msg = e instanceof Error ? `${e.message} ${(e as { logs?: string[] }).logs?.join(" ") ?? ""}` : String(e);
  return (
    msg.match(/Error Code: \w+\. Error Number: \d+\. Error Message: [^.]+/)?.[0] ??
    msg.match(/custom program error: (0x[0-9a-f]+)/i)?.[0] ??
    msg.match(/(MissingRequiredSignature|missing required signature for instruction)/i)?.[0] ??
    msg.match(/"InstructionError":\[[^\]]*\]/)?.[0] ??
    msg.match(/(Transaction simulation failed|signature verification failure|Signature verification failed)[^.\n]*/i)?.[0] ??
    msg.match(/Message: ([^\n]+)/)?.[1]?.trim() ??
    msg.split("\n")[0].slice(0, 200)
  );
}

// ---- pump.fun side: web3.js 1.x, legacy transactions -----------------------

type Ix1 = InstanceType<typeof web3v1.TransactionInstruction>;
type Kp1 = InstanceType<typeof web3v1.Keypair>;

async function send1(ixs: Ix1[], signers: Kp1[]) {
  const tx = new web3v1.Transaction().add(
    web3v1.ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
    ...ixs,
  );
  try {
    return await web3v1.sendAndConfirmTransaction(conn1, tx, signers, { commitment: "confirmed" });
  } catch (e) {
    const logs = (await (e as { getLogs?: (c: unknown) => Promise<string[]> }).getLogs?.(conn1).catch(() => undefined)) ?? [];
    const err = new Error(`${e instanceof Error ? e.message : String(e)} ${logs.join(" ")}`);
    throw err;
  }
}

/**
 * An attack must be refused by the protection it targets: the error text
 * (message + program logs) must match `expect`. Any other failure (RPC,
 * funds, a malformed tx) is a FAIL, not a refusal.
 */
function judge(step: string, e: unknown, expect: RegExp) {
  const text = e instanceof Error ? e.message : String(e);
  const ok = expect.test(text);
  log(step, ok, ok ? `refused: ${errHint(e)}` : `failed for another reason (wanted ${expect}): ${errHint(e)}`);
}

async function mustFail1(step: string, ixs: Ix1[], signers: Kp1[], expect: RegExp) {
  try {
    const sig = await send1(ixs, signers);
    log(step, false, `went through! ${sig}`);
  } catch (e) {
    judge(step, e, expect);
  }
}

// ---- vault side: Vector, web3.js 3.x, V1 transactions -----------------------

async function send3(ixs: TransactionInstruction[], payer: Keypair) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = createV1Transaction({ feePayer: payer.publicKey, instructions: ixs, recentBlockhash: blockhash });
  await tx.sign([payer]);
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

async function mustFail3(step: string, ixs: TransactionInstruction[], payer: Keypair, expect: RegExp) {
  try {
    const r = await send3(ixs, payer);
    log(step, false, `went through! ${r.sig}`);
  } catch (e) {
    judge(step, e, expect);
  }
}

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

async function main() {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) throw new Error("Refusing to run on mainnet");
  const cluster = genesis.slice(0, 8);
  console.log(`RPC ${RPC}  vector ${PROGRAM_ID.toBase58()}  genesis ${cluster}…`);
  for (const [name, id] of [["Vector", PROGRAM_ID], ["pump", pk3(PUMP_PROGRAM_ID)]] as const) {
    if (!(await conn.getAccountInfo(id))?.executable) throw new Error(`${name} is not deployed at ${id.toBase58()} on this cluster`);
  }

  const raw = Uint8Array.from(JSON.parse(readFileSync(join(KEYS, "deployer.json"), "utf8")) as number[]);
  const payer = await Keypair.fromSecretKey(raw); // 3.x, for Vector
  const payer1 = web3v1.Keypair.fromSecretKey(raw); // 1.x, for pump.fun
  console.log(`payer ${payer1.publicKey.toBase58()}  ${sol(await balance(payer1.publicKey))} SOL`);

  // 1. The vault: system PDA of our Falcon key's Vector account.
  const owner = loadFalconKey(`falcon-${cluster}.hex`);
  const [vector] = findVectorPda(FALCON512, owner.publicKey);
  const [vault] = findSystemPda(vector);
  if (!(await conn.getAccountInfo(vector))) {
    const r = await send3([createInitializeFalcon512(payer.publicKey, owner.publicKey)], payer);
    log("register Falcon-512 key", true, `${r.cu} CU, ${r.sig}`);
  } else {
    log("register Falcon-512 key", true, "already registered");
  }
  console.log(`vault (system PDA) ${vault.toBase58()}`);
  // Keep the vault rent-exempt: a system account below the minimum cannot
  // receive a small distribution, and a full withdrawal would close it.
  const rentMin = BigInt(await conn.getMinimumBalanceForRentExemption(0));
  {
    const have = await balance(vault);
    if (have < rentMin) {
      await send3([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vault, lamports: rentMin - have })], payer);
    }
    log("vault holds its rent reserve", (await balance(vault)) >= rentMin, `${sol(await balance(vault))} SOL, reserve ${sol(rentMin)}`);
  }

  // 2. Create the coin, creator = payer.
  const mint = web3v1.Keypair.generate();
  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  {
    const solAmount = new BN(0.05 * LAMPORTS_PER_SOL);
    const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: solAmount, quoteMint: WSOL });
    const ixs = await PUMP_SDK.createV2AndBuyInstructions({
      global, mint: mint.publicKey, name: "Quantum Vault Test", symbol: "QVT", uri: "https://example.invalid/qvt.json",
      creator: payer1.publicKey, user: payer1.publicKey, amount, solAmount: solAmount.muln(100 + SLIPPAGE_PCT).divn(100), mayhemMode: false,
    });
    const sig = await send1(ixs, [payer1, mint]);
    log("create pump.fun coin (create_v2 + buy)", true, `mint ${mint.publicKey.toBase58()}, ${sig}`);
  }

  // 3. Fee sharing → 100 % to the vault.
  const sharingConfig = feeSharingConfigPda(mint.publicKey);
  const readSharing = async () => PUMP_SDK.decodeSharingConfig((await conn1.getAccountInfo(sharingConfig))!);
  {
    const sig = await send1([await PUMP_SDK.createFeeSharingConfig({ creator: payer1.publicKey, mint: mint.publicKey, pool: null })], [payer1]);
    const cfg = await readSharing();
    log("create_fee_sharing_config", true, `config ${sharingConfig.toBase58()}, v${cfg.version}, shareholders ${cfg.shareholders.map((s) => `${s.address.toBase58().slice(0, 6)}…=${s.shareBps}`).join(",")}, ${sig}`);
    const upd = await PUMP_SDK.updateFeeShares({
      authority: payer1.publicKey, mint: mint.publicKey,
      currentShareholders: cfg.shareholders.map((s) => s.address),
      newShareholders: [{ address: pk1(vault), shareBps: 10_000 }],
      bondingCurveComplete: false,
    });
    const sig2 = await send1([upd], [payer1]);
    const after = await readSharing();
    const only = after.shareholders.length === 1 && after.shareholders[0].address.toBase58() === vault.toBase58() && after.shareholders[0].shareBps === 10_000 && after.adminRevoked;
    log("update_fee_shares: 100 % to the vault", only, `adminRevoked ${after.adminRevoked}, ${sig2}`);

    // The creator's Ed25519 key tries to take the fees back.
    const back = await PUMP_SDK.updateFeeShares({
      authority: payer1.publicKey, mint: mint.publicKey,
      currentShareholders: after.shareholders.map((s) => s.address),
      newShareholders: [{ address: payer1.publicKey, shareBps: 10_000 }],
      bondingCurveComplete: false,
    });
    await mustFail1("attack: creator redirects the fee share back to itself", [back], [payer1], /SharingConfigAdminRevoked|Error Number: 6009/);
  }

  // 4. A separate trader buys and sells; creator fees accrue to the sharing config's creator vault.
  const trader = web3v1.Keypair.generate();
  await send1([web3v1.SystemProgram.transfer({ fromPubkey: payer1.publicKey, toPubkey: trader.publicKey, lamports: 5 * LAMPORTS_PER_SOL })], [payer1]);
  // The coin's own token program (create_v2 picks it); read it from the mint.
  const tokenProgram = (await conn1.getAccountInfo(mint.publicKey))!.owner;
  console.log(`mint token program ${tokenProgram.toBase58()}`);
  const creatorVault = creatorVaultPda(sharingConfig);
  const cvBefore = await balance(creatorVault);
  let volume = new BN(0);
  for (let i = 0; i < 3; i++) {
    const st = await sdk.fetchBuyState(mint.publicKey, trader.publicKey, tokenProgram);
    const solAmount = new BN(0.5 * LAMPORTS_PER_SOL);
    const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: solAmount, quoteMint: WSOL });
    const ixs = await PUMP_SDK.buyInstructions({
      global, bondingCurveAccountInfo: st.bondingCurveAccountInfo, bondingCurve: st.bondingCurve,
      associatedUserAccountInfo: st.associatedUserAccountInfo, mint: mint.publicKey, user: trader.publicKey,
      amount, solAmount, slippage: SLIPPAGE_PCT, tokenProgram,
    });
    await send1(ixs, [trader]);
    volume = volume.add(solAmount);
  }
  {
    const accs = await conn1.getParsedTokenAccountsByOwner(trader.publicKey, { mint: mint.publicKey });
    const held = new BN(accs.value[0].account.data.parsed.info.tokenAmount.amount as string);
    const amount = held.divn(2);
    const st = await sdk.fetchSellState(mint.publicKey, trader.publicKey, tokenProgram);
    const solAmount = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount });
    const ixs = await PUMP_SDK.sellInstructions({
      global, bondingCurveAccountInfo: st.bondingCurveAccountInfo, bondingCurve: st.bondingCurve, mint: mint.publicKey,
      user: trader.publicKey, amount, solAmount, slippage: SLIPPAGE_PCT, tokenProgram, mayhemMode: false,
    });
    await send1(ixs, [trader]);
    volume = volume.add(solAmount);
  }
  const accrued = (await balance(creatorVault)) - cvBefore;
  log("trades: creator fees accrue to the sharing config", accrued > 0n, `3 buys + 1 sell, ~${sol(volume)} SOL volume, creator vault +${sol(accrued)} SOL`);

  // 5. Distribute (permissionless; the trader sends it, not the creator).
  const vaultBefore = await balance(vault);
  {
    const cvPre = await balance(creatorVault);
    const { instructions } = await sdk.buildDistributeCreatorFeesInstructions(mint.publicKey, { payer: trader.publicKey });
    const sig = await send1(instructions, [trader]);
    const got = (await balance(vault)) - vaultBefore;
    const cvPost = await balance(creatorVault);
    log(
      "distribute_creator_fees → vault",
      got > 0n && got === cvPre - cvPost,
      `vault +${sol(got)} SOL = everything that left the creator vault (${sol(cvPre)} → ${sol(cvPost)} SOL kept as its rent), sent by a third party, ${sig}`,
    );
  }
  const fees = (await balance(vault)) - vaultBefore;

  // 6. The vault only moves with the Falcon key.
  const receiver = (await Keypair.generate()).publicKey;
  const transfer = (to: PublicKey, lamports: bigint) => SystemProgram.transfer({ fromPubkey: vault, toPubkey: to, lamports });
  const vectorFailed = (what: string) => new RegExp(`Program ${PROGRAM_ID.toBase58()} failed: ${what}`);
  await mustFail3(
    "sanity: nobody can sign a plain transfer out of the vault PDA",
    [transfer(payer.publicKey, fees)],
    payer,
    /signature verification|missing.*signature|unknown signer|Signature.*fail/i,
  );
  await mustFail3(
    "attack: creator's Ed25519 key, passthrough without a Falcon signature",
    [createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(payer.publicKey, fees)])],
    payer,
    vectorFailed("custom program error: 0x1"), // NotAdvanced, raised by Vector itself
  );

  const slot = BigInt(await conn.getSlot("confirmed"));
  const nonce = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
  const pass = createSystemPassthroughInstruction(FALCON512, owner.publicKey, [transfer(receiver, fees)]);
  const adv = signAdvanceInstructionFalcon512(owner, nonce, [], [pass], payer.publicKey, slot + 150n);
  const r = await send3([adv, pass], payer);
  const got = await balance(receiver);
  log("withdraw the distributed fees with Falcon-512", got === fees, `receiver got ${sol(got)} SOL of ${sol(fees)}, tx ${r.size} B, ${r.cu} CU, ${r.sig}`);
  const expected = advanceVectorDigest(FALCON512, nonce, owner.publicKey, [], [pass], payer.publicKey, slot + 150n);
  const now = (await fetchVectorAccount(conn, FALCON512, owner.publicKey)).nonce;
  log("nonce advanced to the signed digest", Buffer.from(now).equals(Buffer.from(expected)), "");
  log("vault keeps its rent reserve after the withdrawal", (await balance(vault)) >= rentMin, `${sol(await balance(vault))} SOL`);

  // Replay with the vault funded again, so only the nonce can stop it.
  await send3([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vault, lamports: fees })], payer);
  await mustFail3("attack: replay of the withdrawal (vault refilled)", [adv, pass], payer, vectorFailed("missing required signature"));
  log("replay moved nothing", (await balance(receiver)) === got, `receiver still ${sol(await balance(receiver))} SOL`);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  writeFileSync(
    new URL(`../pump-fees-result-${cluster}.json`, import.meta.url),
    JSON.stringify({ rpc: RPC, pumpClonedFrom: "mainnet-beta", vector: PROGRAM_ID.toBase58(), vault: vault.toBase58(), mint: mint.publicKey.toBase58(), sharingConfig: sharingConfig.toBase58(), at: new Date().toISOString(), results }, null, 2),
  );
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(errHint(e));
  console.error(e);
  process.exitCode = 1;
});
