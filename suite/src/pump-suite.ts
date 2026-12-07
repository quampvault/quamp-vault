/**
 * Quantum Vault × pump.fun: the edge cases of the fee path (localnet only).
 *
 * Runs on the validator from setup/localnet-pump.sh (real pump.fun programs
 * cloned from mainnet-beta, fake SOL). Every case gets its own coin and its
 * own fresh Falcon key, so its vault starts clean.
 *
 *   QV-01  vault never funded: fees under rent stay put, fees above rent
 *          create the vault; nothing is lost
 *   QV-08  v3 trades keep the creator fee on the curve: distribute needs the
 *          sweep in the same transaction
 *   QV-05  graduation: buy out the curve, migrate as a random wallet, the
 *          pool's coin creator is the fee sharing config
 *   QV-06  pool-era fees (PumpSwap) reach the vault, then a Falcon withdrawal
 *
 * Env: QV_RPC (default http://127.0.0.1:8899), QV_KEYS_DIR. Refuses mainnet.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import BN from "bn.js";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  OnlinePumpSdk,
  PUMP_PROGRAM_ID,
  PUMP_SDK,
  canonicalPumpPoolPda,
  creatorVaultPda,
  feeSharingConfigPda,
  getBuyTokenAmountFromSolAmount,
  getBuyV3TokenAmountFromQuoteAmount,
  getSellSolAmountFromTokenAmount,
} from "@pump-fun/pump-sdk";
import { OnlinePumpAmmSdk, PUMP_AMM_SDK, coinCreatorVaultAtaPda, coinCreatorVaultAuthorityPda } from "@pump-fun/pump-sdk/swap";
import {
  FALCON512,
  PROGRAM_ID,
  advanceVectorDigest,
  createInitializeFalcon512,
  createSystemPassthroughInstruction,
  createV1Transaction,
  falcon512Keygen,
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
const TOKEN_PROGRAM = new web3v1.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SLIPPAGE_PCT = 10;

const conn = new Connection(RPC, "confirmed");
const conn1 = new web3v1.Connection(RPC, "confirmed");
const sdk = new OnlinePumpSdk(conn1 as never);
const amm = new OnlinePumpAmmSdk(conn1 as never);

const results: { id: string; step: string; ok: boolean; detail: string }[] = [];
let current = "";
const log = (step: string, ok: boolean, detail = "") => {
  results.push({ id: current, step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${current}  ${step}${detail ? `  ${detail}` : ""}`);
};
const note = (step: string, detail: string) => console.log(`INFO  ${current}  ${step}  ${detail}`);
const sol = (l: bigint | number | BN) => (Number(l.toString()) / LAMPORTS_PER_SOL).toFixed(6);
const balance = async (pk: { toBase58(): string }) => BigInt(await conn.getBalance(pk3(pk)));

function errHint(msg: string) {
  return (
    msg.match(/Error Code: \w+\. Error Number: \d+\. Error Message: [^.]+/)?.[0] ??
    msg.match(/Program \w+ failed: [^"\]]+?(?= Program|$)/)?.[0] ??
    msg.match(/txerr=\S+/)?.[0] ??
    msg.split("\n")[0].slice(0, 200)
  );
}

// ── pump.fun side: web3.js 1.x, legacy transactions ─────────────────

type Ix1 = InstanceType<typeof web3v1.TransactionInstruction>;
type Kp1 = InstanceType<typeof web3v1.Keypair>;
type Pk1 = InstanceType<typeof web3v1.PublicKey>;

async function send1(ixs: Ix1[], signers: Kp1[], units = 800_000) {
  const tx = new web3v1.Transaction().add(web3v1.ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs);
  try {
    return await web3v1.sendAndConfirmTransaction(conn1, tx, signers, { commitment: "confirmed" });
  } catch (e) {
    const logs = (await (e as { getLogs?: (c: unknown) => Promise<string[]> }).getLogs?.(conn1).catch(() => undefined)) ?? [];
    throw new Error(`${e instanceof Error ? e.message : String(e)} ${logs.join(" ")}`);
  }
}

async function mustFail1(step: string, ixs: Ix1[], signers: Kp1[], expect: RegExp) {
  try {
    const sig = await send1(ixs, signers);
    log(step, false, `went through! ${sig}`);
    return null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const ok = expect.test(msg);
    log(step, ok, ok ? `refused: ${errHint(msg)}` : `failed for another reason (wanted ${expect}): ${msg.slice(0, 600)}`);
    return msg;
  }
}

async function mustPass1(step: string, ixs: Ix1[], signers: Kp1[], units?: number) {
  try {
    return await send1(ixs, signers, units);
  } catch (e) {
    log(step, false, `unexpected error: ${(e instanceof Error ? e.message : String(e)).slice(0, 800)}`);
    return null;
  }
}

// ── vault side: Vector, web3.js 3.x, V1 transactions ────────────────

let payer: Keypair;
let payer1: Kp1;
let rentMin = 0n;

async function send3(ixs: TransactionInstruction[]) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = createV1Transaction({ feePayer: payer.publicKey, instructions: ixs, recentBlockhash: blockhash });
  await tx.sign([payer]);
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
  return sig;
}

type Vault = { kp: Falcon512Keypair; vector: PublicKey; vault: PublicKey };

async function newVault(fund: bigint): Promise<Vault> {
  const kp = falcon512Keygen();
  const [vector] = findVectorPda(FALCON512, kp.publicKey);
  await send3([createInitializeFalcon512(payer.publicKey, kp.publicKey)]);
  const vault = findSystemPda(vector)[0];
  if (fund > 0n) await send3([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vault, lamports: fund })]);
  return { kp, vector, vault };
}

/** Falcon withdrawal of `lamports` to a fresh receiver; checks amount and nonce. */
async function falconWithdraw(step: string, v: Vault, lamports: bigint) {
  const to = (await Keypair.generate()).publicKey;
  // The receiver must be rent-exempt after the transfer: give it the minimum first.
  await send3([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: rentMin })]);
  const nonce = (await fetchVectorAccount(conn, FALCON512, v.kp.publicKey)).nonce;
  const vu = BigInt(await conn.getSlot("confirmed")) + 150n;
  const pass = createSystemPassthroughInstruction(FALCON512, v.kp.publicKey, [
    SystemProgram.transfer({ fromPubkey: v.vault, toPubkey: to, lamports }),
  ]);
  const adv = signAdvanceInstructionFalcon512(v.kp, nonce, [], [pass], payer.publicKey, vu);
  try {
    await send3([adv, pass]);
  } catch (e) {
    log(step, false, (e instanceof Error ? e.message : String(e)).slice(0, 600));
    return;
  }
  const digest = advanceVectorDigest(FALCON512, nonce, v.kp.publicKey, [], [pass], payer.publicKey, vu);
  const now = (await fetchVectorAccount(conn, FALCON512, v.kp.publicKey)).nonce;
  log(step, (await balance(to)) - rentMin === lamports && Buffer.from(now).equals(Buffer.from(digest)) && (await balance(v.vault)) >= rentMin,
    `receiver got ${sol((await balance(to)) - rentMin)} SOL, vault left ${sol(await balance(v.vault))} SOL`);
}

// ── pump.fun helpers ─────────────────────────────────────────────────

async function fundedWallet(solAmount: number): Promise<Kp1> {
  const k = web3v1.Keypair.generate();
  await send1([web3v1.SystemProgram.transfer({ fromPubkey: payer1.publicKey, toPubkey: k.publicKey, lamports: solAmount * LAMPORTS_PER_SOL })], [payer1]);
  return k;
}

type Coin = { mint: Pk1; tokenProgram: Pk1; sharingConfig: Pk1; creatorVault: Pk1 };

/** New coin, creator = payer, fee sharing set to 100 % to `vault` (adminRevoked). */
async function newCoin(vault: PublicKey, name: string): Promise<Coin> {
  const mint = web3v1.Keypair.generate();
  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  const solAmount = new BN(0.02 * LAMPORTS_PER_SOL);
  const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: solAmount, quoteMint: WSOL });
  await send1(await PUMP_SDK.createV2AndBuyInstructions({
    global, mint: mint.publicKey, name, symbol: "QVT", uri: "https://example.invalid/qvt.json",
    creator: payer1.publicKey, user: payer1.publicKey, amount, solAmount: solAmount.muln(100 + SLIPPAGE_PCT).divn(100), mayhemMode: false,
  }), [payer1, mint]);
  const sharingConfig = feeSharingConfigPda(mint.publicKey);
  await send1([await PUMP_SDK.createFeeSharingConfig({ creator: payer1.publicKey, mint: mint.publicKey, pool: null })], [payer1]);
  const cfg = PUMP_SDK.decodeSharingConfig((await conn1.getAccountInfo(sharingConfig))!);
  await send1([await PUMP_SDK.updateFeeShares({
    authority: payer1.publicKey, mint: mint.publicKey,
    currentShareholders: cfg.shareholders.map((s) => s.address),
    newShareholders: [{ address: pk1(vault), shareBps: 10_000 }],
    bondingCurveComplete: false,
  })], [payer1]);
  const after = PUMP_SDK.decodeSharingConfig((await conn1.getAccountInfo(sharingConfig))!);
  if (!after.adminRevoked || after.shareholders[0].address.toBase58() !== vault.toBase58()) throw new Error("fee sharing not set to the vault");
  const tokenProgram = (await conn1.getAccountInfo(mint.publicKey))!.owner;
  return { mint: mint.publicKey, tokenProgram, sharingConfig, creatorVault: creatorVaultPda(sharingConfig) };
}

/** v1 buys (fees go straight to the creator vault) and one sell. */
async function tradeV1(c: Coin, trader: Kp1, buys: number[], sellHalf = true) {
  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  for (const s of buys) {
    const st = await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram);
    const solAmount = new BN(Math.round(s * LAMPORTS_PER_SOL));
    const amount = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: solAmount, quoteMint: WSOL });
    await send1(await PUMP_SDK.buyInstructions({
      global, bondingCurveAccountInfo: st.bondingCurveAccountInfo, bondingCurve: st.bondingCurve,
      associatedUserAccountInfo: st.associatedUserAccountInfo, mint: c.mint, user: trader.publicKey,
      amount, solAmount, slippage: SLIPPAGE_PCT, tokenProgram: c.tokenProgram,
    }), [trader]);
  }
  if (!sellHalf) return;
  const accs = await conn1.getParsedTokenAccountsByOwner(trader.publicKey, { mint: c.mint });
  const amount = new BN(accs.value[0].account.data.parsed.info.tokenAmount.amount as string).divn(2);
  const st = await sdk.fetchSellState(c.mint, trader.publicKey, c.tokenProgram);
  const solAmount = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount });
  await send1(await PUMP_SDK.sellInstructions({
    global, bondingCurveAccountInfo: st.bondingCurveAccountInfo, bondingCurve: st.bondingCurve, mint: c.mint,
    user: trader.publicKey, amount, solAmount, slippage: SLIPPAGE_PCT, tokenProgram: c.tokenProgram, mayhemMode: false,
  }), [trader]);
}

/** Full distribution as the SDK builds it, sent by `by`; checks vault delta == creator-vault delta. */
async function distribute(step: string, c: Coin, v: Vault, by: Kp1) {
  const vPre = await balance(v.vault);
  const cvPre = await balance(c.creatorVault);
  const built = await sdk.buildDistributeCreatorFeesInstructions(c.mint, { payer: by.publicKey });
  const sig = await mustPass1(step, built.instructions, [by]);
  if (!sig) return null;
  const got = (await balance(v.vault)) - vPre;
  return { got, cvDelta: cvPre - (await balance(c.creatorVault)), isGraduated: built.isGraduated, n: built.instructions.length };
}

async function run(id: string, title: string, fn: () => Promise<void>) {
  current = id;
  console.log(`\n── ${id} ${title}`);
  try {
    await fn();
  } catch (e) {
    log("case crashed", false, (e instanceof Error ? e.message : String(e)).slice(0, 800));
  }
}

// ── Cases ────────────────────────────────────────────────────────────

async function main() {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) throw new Error("Refusing to run on mainnet");
  for (const [name, id] of [["Vector", PROGRAM_ID], ["pump", pk3(PUMP_PROGRAM_ID)]] as const) {
    if (!(await conn.getAccountInfo(id))?.executable) throw new Error(`${name} is not deployed at ${id.toBase58()}`);
  }
  const raw = Uint8Array.from(JSON.parse(readFileSync(join(KEYS, "deployer.json"), "utf8")) as number[]);
  payer = await Keypair.fromSecretKey(raw);
  payer1 = web3v1.Keypair.fromSecretKey(raw);
  rentMin = BigInt(await conn.getMinimumBalanceForRentExemption(0));
  console.log(`RPC ${RPC}  genesis ${genesis.slice(0, 8)}…  payer ${sol(await balance(payer1.publicKey))} SOL`);

  await run("QV-01", "vault never funded: what a distribution does, and that nothing is lost", async () => {
    const v = await newVault(0n);
    const c = await newCoin(v.vault, "QV Empty Vault");
    const trader = await fundedWallet(10);
    /** Sends the SDK distribution; whatever happens, the fees must be either in the vault or still in the creator vault. */
    const attempt = async (label: string) => {
      const cvPre = await balance(c.creatorVault);
      const vPre = await balance(v.vault);
      const built = await sdk.buildDistributeCreatorFeesInstructions(c.mint, { payer: trader.publicKey });
      let outcome: string;
      try {
        await send1(built.instructions, [trader]);
        outcome = "landed";
      } catch (e) {
        outcome = `refused: ${errHint(e instanceof Error ? e.message : String(e))}`;
      }
      const moved = (await balance(v.vault)) - vPre;
      const left = cvPre - (await balance(c.creatorVault));
      note(label, `${outcome}; creator vault -${sol(left)} SOL, vault +${sol(moved)} SOL`);
      log(`${label}: nothing lost`, moved === left && moved >= 0n);
      return { outcome, moved };
    };
    const cvExcess = async () => (await balance(c.creatorVault)) - rentMin;
    await tradeV1(c, trader, [0.05], false);
    const e1 = await cvExcess();
    log("precondition: accrued fees are above 0 and under rent", e1 > 0n && e1 < rentMin, `${e1} lamports`);
    const small = await attempt("small fees (under rent) to an empty vault");
    log("observed: it lands as a no-op, the fees stay in the creator vault", small.outcome === "landed" && small.moved === 0n && (await cvExcess()) === e1);
    await tradeV1(c, trader, [1, 1], false);
    const e2 = await cvExcess();
    log("precondition: accrued fees are above rent", e2 > rentMin, `${sol(e2)} SOL`);
    const big = await attempt("fees above rent to an empty vault");
    log("observed: it lands, creates the vault and moves all accrued fees", big.outcome === "landed" && big.moved === e2 && (await balance(v.vault)) === e2);
    if (big.moved > rentMin) await falconWithdraw("Falcon withdrawal of the fees above rent", v, big.moved - rentMin);
  });

  await run("QV-08", "v3 trades: distribute needs the sweep in the same transaction", async () => {
    const v = await newVault(rentMin);
    const c = await newCoin(v.vault, "QV V3 Sweep");
    const trader = await fundedWallet(5);
    for (const s of [0.4, 0.6]) {
      const st = await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram);
      const quoteAmount = new BN(Math.round(s * LAMPORTS_PER_SOL));
      const amount = getBuyV3TokenAmountFromQuoteAmount({
        global: await sdk.fetchGlobal(), feeConfig: await sdk.fetchFeeConfig(), mintSupply: st.bondingCurve.tokenTotalSupply,
        bondingCurve: st.bondingCurve, amount: quoteAmount, curveBaseTokenBalance: st.curveBaseTokenBalance,
      });
      await send1(await PUMP_SDK.buyExactQuoteInV3Instructions({
        bondingCurve: st.bondingCurve, associatedUserAccountInfo: st.associatedUserAccountInfo, mint: c.mint,
        user: trader.publicKey, amount, quoteAmount, slippage: SLIPPAGE_PCT, tokenProgram: c.tokenProgram,
      }), [trader]);
    }
    const curve = (await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram)).bondingCurve;
    log("v3 buys keep the creator fee on the curve", curve.creatorFee.gtn(0), `curve.creatorFee ${sol(curve.creatorFee)} SOL`);
    const cfg = PUMP_SDK.decodeSharingConfig((await conn1.getAccountInfo(c.sharingConfig))!);
    const alone = await PUMP_SDK.distributeCreatorFees({ mint: c.mint, sharingConfig: cfg, sharingConfigAddress: c.sharingConfig });
    const vPre = await balance(v.vault);
    const msg = await mustFail1("distribute alone (no sweep)", [alone], [trader], /Error Number: 6095|CreatorFeesNotSwept/);
    if (msg && !/6095/.test(msg)) note("exact refusal", errHint(msg));
    const wrong = await PUMP_SDK.sweepCreatorFeeInstruction({ payer: trader.publicKey, mint: c.mint, creator: pk1(v.vault), quoteMint: WSOL });
    await mustFail1("sweep alone with the wrong creator (the vault)", [wrong], [trader], /Error Code: ConstraintSeeds\. Error Number: 2006/);
    log("nothing moved by the refused attempts", (await balance(v.vault)) === vPre);
    const cvBefore = await balance(c.creatorVault);
    const cvExcess = cvBefore > rentMin ? cvBefore - rentMin : 0n; // the creator vault may not exist yet: the sweep then pays its rent
    const d = await distribute("SDK distribution (sweep + distribute in one tx)", c, v, trader);
    const after = (await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram)).bondingCurve;
    const swept = BigInt(curve.creatorFee.toString());
    if (d) log("vault got exactly the swept curve fee (+ creator-vault excess), curve.creatorFee is 0",
      d.got === swept + cvExcess && after.creatorFee.isZero(), `+${sol(d.got)} SOL = ${sol(swept)} swept + ${sol(cvExcess)} excess, ${d.n} ix`);
    if (d) await falconWithdraw("Falcon withdrawal of the v3 fees", v, d.got);
  });

  await run("QV-05/06", "graduation: curve bought out, migrated by anyone, pool fees reach the vault", async () => {
    const v = await newVault(rentMin);
    const c = await newCoin(v.vault, "QV Graduation");
    const trader = await fundedWallet(150);
    await tradeV1(c, trader, [0.5], false); // some curve-era fees first
    // Buy out the curve with one v3 exact-quote buy past the remaining supply.
    {
      const st = await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram);
      const quoteAmount = new BN(100 * LAMPORTS_PER_SOL);
      await mustPass1("buy out the curve (v3, budget past the remaining supply)", await PUMP_SDK.buyExactQuoteInV3Instructions({
        bondingCurve: st.bondingCurve, associatedUserAccountInfo: st.associatedUserAccountInfo, mint: c.mint,
        user: trader.publicKey, amount: new BN(1), quoteAmount, slippage: 0, tokenProgram: c.tokenProgram,
      }), [trader], 1_000_000);
    }
    const curve = (await sdk.fetchBuyState(c.mint, trader.publicKey, c.tokenProgram)).bondingCurve;
    log("curve complete", curve.complete, `curve.creatorFee ${sol(curve.creatorFee)} SOL`);
    if (!curve.complete) return;
    const global = await sdk.fetchGlobal();
    const migrator = await fundedWallet(1);
    const mig = await PUMP_SDK.migrateV2Instruction({
      withdrawAuthority: global.withdrawAuthority, mint: c.mint, user: migrator.publicKey,
      baseTokenProgram: c.tokenProgram, quoteTokenProgram: TOKEN_PROGRAM,
    });
    const migSig = await mustPass1("migrate_v2 sent by a random wallet (permissionless)", [mig], [migrator], 1_000_000);
    if (!migSig) return;
    const poolKey = canonicalPumpPoolPda(c.mint);
    const pool = await amm.fetchPool(poolKey);
    log("pool coin_creator = the fee sharing config", pool.coinCreator.toBase58() === c.sharingConfig.toBase58(), `pool ${poolKey.toBase58()}`);

    // 1st distribution: clears the curve-era fees (and any from the post-completion leg).
    const d1 = await distribute("distribution right after migration (curve-era fees)", c, v, trader);
    if (!d1) return;
    log("curve-era fees: vault got everything that left", d1.isGraduated && d1.got > 0n, `+${sol(d1.got)} SOL, ${d1.n} ix`);
    const ata = coinCreatorVaultAtaPda(coinCreatorVaultAuthorityPda(c.sharingConfig), WSOL, TOKEN_PROGRAM);
    const ataAmount = async () => {
      const info = await conn1.getAccountInfo(ata);
      return info ? BigInt(info.data.readBigUInt64LE(64)) : 0n;
    };
    const ata0 = await ataAmount();
    note("pool fee bucket before the trades", `Pool.creatorFees ${sol((await amm.fetchPool(poolKey)).creatorFees ?? new BN(0))} SOL (fees of the completion buy's pool leg wait here until a trade or sweep moves them)`);
    // Pool-era trades on PumpSwap.
    let volume = 0n;
    for (const s of [2, 3]) {
      const state = await amm.swapSolanaState(poolKey, trader.publicKey);
      if (await mustPass1(`PumpSwap buy ${s} SOL`, await PUMP_AMM_SDK.buyQuoteInput(state, new BN(s * LAMPORTS_PER_SOL), SLIPPAGE_PCT), [trader])) volume += BigInt(s * LAMPORTS_PER_SOL);
    }
    {
      const state = await amm.swapSolanaState(poolKey, trader.publicKey);
      const accs = await conn1.getParsedTokenAccountsByOwner(trader.publicKey, { mint: c.mint });
      const held = new BN(accs.value[0].account.data.parsed.info.tokenAmount.amount as string);
      await mustPass1("PumpSwap sell 10 % of the bag", await PUMP_AMM_SDK.sellBaseInput(state, held.divn(10), SLIPPAGE_PCT), [trader]);
    }
    const poolFees = (await ataAmount()) - ata0;
    log("PumpSwap trades paid creator fees into the pool's coin-creator vault", poolFees > 0n,
      `+${sol(poolFees)} WSOL after ~${sol(volume)} SOL of buys + 1 sell, ATA ${ata.toBase58()}`);
    // 2nd distribution: only pool-era fees are left to move.
    const d2 = await distribute("distribution of the pool-era fees (sweep + transfer to pump + distribute)", c, v, trader);
    if (!d2) return;
    log("vault got exactly the pool-era fees, the pool's creator vault is empty",
      d2.isGraduated && d2.got === poolFees + d2.cvDelta && (await ataAmount()) === 0n, `+${sol(d2.got)} SOL = ${sol(poolFees)} pool + ${sol(d2.cvDelta)}`);
    await falconWithdraw("Falcon withdrawal of curve-era + pool-era fees", v, d1.got + d2.got);
  });

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`FAIL ${f.id} ${f.step}: ${f.detail.slice(0, 300)}`);
  writeFileSync(
    new URL(`../pump-suite-result-${genesis.slice(0, 8)}.json`, import.meta.url),
    JSON.stringify({ rpc: RPC, pumpClonedFrom: "mainnet-beta", vector: PROGRAM_ID.toBase58(), at: new Date().toISOString(), results }, null, 2),
  );
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
