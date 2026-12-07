/**
 * "Collect": move a coin's accrued creator fees from pump.fun into the
 * shareholders of its sharing config, the Quantum Vault among them.
 *
 * pump.fun's `distribute_creator_fees` is permissionless and pays only the
 * addresses frozen in the coin's config, so whoever signs this transaction
 * pays its network fee and can direct nothing. Newer coins keep the creator
 * fee on the curve until it is swept; pump-sdk 4.x builds the sweep and the
 * distribution together, which is why this one file uses that version
 * (`pump-sdk-v4`) while the launch and trade paths stay on the version they
 * were built and tested with.
 */
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import { OnlinePumpSdk } from 'pump-sdk-v4';
import { creatorVaultPda, feeSharingConfigPda } from '@pump-fun/pump-sdk';

export interface CollectBuild {
  /** Unsigned, base64. Null when there is nothing to move yet. */
  transaction: string | null;
  /** Lamports sitting in pump.fun's creator vault above its rent (before any sweep). */
  waitingLamports: string;
}

/**
 * Creator fees of a coin that are still at pump.fun and that a Collect would
 * pay out now: the creator vault plus the fees not yet swept off the curve
 * (pump.fun's own `get_minimum_distributable_fee` view, one simulation).
 * Not cached: the figure must drop right after a Collect and rise with the
 * next trade. `simulationSigner` only pays the simulated fee and must hold
 * some SOL (the asking wallet). Throws when the chain cannot be read: a
 * caller shows "unknown", never zero.
 */
export async function waitingCreatorFees(connection: Connection, mint: PublicKey, simulationSigner: PublicKey): Promise<bigint> {
  const fee = await new OnlinePumpSdk(connection).getMinimumDistributableFee(mint, simulationSigner);
  return BigInt(fee.distributableFees.toString());
}

export async function buildCollectTransaction(connection: Connection, mint: PublicKey, payer: PublicKey): Promise<CollectBuild> {
  const sdk = new OnlinePumpSdk(connection);
  const creatorVault = creatorVaultPda(feeSharingConfigPda(mint));
  const [balance, rent, built] = await Promise.all([
    connection.getBalance(creatorVault, 'confirmed'),
    connection.getMinimumBalanceForRentExemption(0),
    sdk.buildDistributeCreatorFeesInstructions(mint, { payer }),
  ]);
  const waiting = BigInt(Math.max(0, balance - rent));
  if (!built.instructions.length) return { transaction: null, waitingLamports: waiting.toString() };
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
      ...built.instructions,
    ],
  }).compileToV0Message();
  return {
    transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
    waitingLamports: waiting.toString(),
  };
}
