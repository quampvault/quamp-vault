/**
 * Lists the pump.fun accounts a local validator must clone (read-only RPC).
 *
 * Programs and config accounts are read from QV_CLONE_RPC (default
 * mainnet-beta, so the program code matches @pump-fun/pump-sdk). Nothing is
 * sent: it only reads. Writes setup/pump-clone.txt, one "<kind> <address>"
 * per line, for setup/localnet-pump.sh.
 */
import { writeFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  AMM_GLOBAL_PDA,
  AMM_GLOBAL_VOLUME_ACCUMULATOR_PDA,
  FEE_PROGRAM_GLOBAL_PDA,
  GLOBAL_PDA,
  GLOBAL_VOLUME_ACCUMULATOR_PDA,
  MAYHEM_PROGRAM_ID,
  OnlinePumpSdk,
  PUMP_AMM_PROGRAM_ID,
  PUMP_FEE_CONFIG_PDA,
  PUMP_FEE_PROGRAM_ID,
  PUMP_PROGRAM_ID,
  QUOTE_CONTROL_PDA,
  getGlobalParamsPda,
  getSolVaultPda,
} from "@pump-fun/pump-sdk";

import { OnlinePumpAmmSdk, PUMP_AMM_FEE_CONFIG_PDA } from "@pump-fun/pump-sdk/swap";

const RPC = process.env.QV_CLONE_RPC ?? "https://api.mainnet-beta.solana.com";
import { web3v1 } from "./web3v1.js";

const TOKEN = new web3v1.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new web3v1.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = new web3v1.PublicKey("So11111111111111111111111111111111111111112");
const wsolAta = (owner: { toBase58(): string }) =>
  web3v1.PublicKey.findProgramAddressSync([new web3v1.PublicKey(owner.toBase58()).toBuffer(), TOKEN.toBuffer(), WSOL.toBuffer()], ATA)[0];

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const sdk = new OnlinePumpSdk(new web3v1.Connection(RPC, "confirmed") as never);
  const global = await sdk.fetchGlobal();
  // PumpSwap (graduated coins): its fee config and fee recipients with their WSOL accounts.
  const ammGlobal = await new OnlinePumpAmmSdk(new web3v1.Connection(RPC, "confirmed") as never).fetchGlobalConfigAccount();

  const programs: Record<string, { toBase58(): string }> = {
    pump: PUMP_PROGRAM_ID,
    pump_amm: PUMP_AMM_PROGRAM_ID,
    pump_fees: PUMP_FEE_PROGRAM_ID,
    mayhem: MAYHEM_PROGRAM_ID,
  };
  const accounts: Record<string, { toBase58(): string }> = {
    global: GLOBAL_PDA,
    global_volume_accumulator: GLOBAL_VOLUME_ACCUMULATOR_PDA,
    fee_config: PUMP_FEE_CONFIG_PDA,
    fee_program_global: FEE_PROGRAM_GLOBAL_PDA,
    quote_control: QUOTE_CONTROL_PDA,
    amm_global: AMM_GLOBAL_PDA,
    amm_global_volume_accumulator: AMM_GLOBAL_VOLUME_ACCUMULATOR_PDA,
    mayhem_global_params: getGlobalParamsPda(),
    mayhem_sol_vault: getSolVaultPda(),
    fee_recipient: global.feeRecipient,
    reserved_fee_recipient: global.reservedFeeRecipient,
    amm_fee_config: PUMP_AMM_FEE_CONFIG_PDA,
    amm_reserved_fee_recipient: ammGlobal.reservedFeeRecipient,
    amm_reserved_fee_recipient_wsol: wsolAta(ammGlobal.reservedFeeRecipient),
  };
  const lists: [string, { toBase58(): string }[]][] = [
    ["fee_recipients", global.feeRecipients],
    ["reserved_fee_recipients", global.reservedFeeRecipients],
    ["buyback_fee_recipients", global.buybackFeeRecipients ?? []],
    ["amm_protocol_fee_recipients", ammGlobal.protocolFeeRecipients],
    ["amm_protocol_fee_recipients_wsol", ammGlobal.protocolFeeRecipients.map(wsolAta)],
    ["amm_reserved_fee_recipients", ammGlobal.reservedFeeRecipients ?? []],
    ["amm_reserved_fee_recipients_wsol", (ammGlobal.reservedFeeRecipients ?? []).map(wsolAta)],
    ["amm_buyback_fee_recipients", ammGlobal.buybackFeeRecipients ?? []],
    ["amm_buyback_fee_recipients_wsol", (ammGlobal.buybackFeeRecipients ?? []).map(wsolAta)],
  ];
  for (const [name, keys] of lists) keys.forEach((k, i) => (accounts[`${name}_${i}`] = k));

  const lines: string[] = [];
  for (const [name, pk] of Object.entries(programs)) {
    const info = await conn.getAccountInfo(new PublicKey(pk.toBase58()));
    console.log(`program ${name.padEnd(28)} ${pk.toBase58()} ${info?.executable ? "ok" : "MISSING"}`);
    if (info?.executable) lines.push(`program ${pk.toBase58()}`);
  }
  const keys = Object.entries(accounts).filter(([, pk]) => pk.toBase58() !== PublicKey.default.toBase58());
  const infos = await conn.getMultipleAccountsInfo(keys.map(([, pk]) => new PublicKey(pk.toBase58())));
  keys.forEach(([name, pk], i) => {
    const info = infos[i];
    console.log(`account ${name.padEnd(28)} ${pk.toBase58()} ${info ? `${info.data.length} B` : "absent"}`);
    if (info) lines.push(`account ${pk.toBase58()}`);
  });
  console.log(`createV2Enabled ${global.createV2Enabled}  creatorFeeConfigurable ${global.creatorFeeConfigurable}`);
  writeFileSync(new URL("../setup/pump-clone.txt", import.meta.url), [...new Set(lines)].join("\n") + "\n");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
