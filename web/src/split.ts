/**
 * The fee split of a launch whose creator share goes to a Quantum Vault.
 *
 * Same two pump.fun instructions as the holder-rewards split
 * of the site, with the vault in the place of the launcher's
 * own wallet. Who else is paid does not change:
 *
 *  - no holder rewards: the vault gets 100 % (a plain launch pays the launcher
 *    100 %, and a referrer nothing);
 *  - holder rewards: the vault gets what the launcher would have got, the
 *    rewards vault and the referrer get exactly what they get today.
 *
 * The split can be written once. After it, nobody can redirect the fees,
 * including the launcher's wallet key.
 */
import type { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { PumpSdk } from '@pump-fun/pump-sdk';
import { HOLDER_BPS_STEPS, REFERRAL_BPS, isHolderBpsStep } from './shares';

export interface VaultShareholder {
  address: PublicKey;
  shareBps: number;
}

export function vaultSplitShareholders(input: {
  creator: PublicKey;
  quantumVault: PublicKey;
  holderBps: number;
  rewardsVault?: PublicKey | null;
  referrer?: PublicKey | null;
}): VaultShareholder[] {
  const { creator, quantumVault, holderBps, rewardsVault, referrer } = input;
  if (quantumVault.equals(creator)) throw new Error('The vault cannot be the launcher’s own wallet');
  if (holderBps === 0) return [{ address: quantumVault, shareBps: 10_000 }];
  if (!isHolderBpsStep(holderBps)) throw new Error(`holderBps must be one of ${HOLDER_BPS_STEPS.join(', ')}`);
  if (!rewardsVault) throw new Error('Holder rewards requested but no rewards vault is configured');
  if (rewardsVault.equals(quantumVault) || rewardsVault.equals(creator)) throw new Error('The rewards vault must be a different address');
  const creatorBps = 10_000 - holderBps;
  if (creatorBps <= 0) throw new Error('With 100 % to holders there is no creator share to put in a vault');
  const refBps =
    referrer && REFERRAL_BPS > 0 && !referrer.equals(creator) && !referrer.equals(rewardsVault) && !referrer.equals(quantumVault) && creatorBps > REFERRAL_BPS
      ? REFERRAL_BPS
      : 0;
  return [
    { address: quantumVault, shareBps: creatorBps - refBps },
    { address: rewardsVault, shareBps: holderBps },
    ...(refBps > 0 && referrer ? [{ address: referrer, shareBps: refBps }] : []),
  ];
}

export async function buildVaultSplitInstructions(input: {
  sdk: PumpSdk;
  creator: PublicKey;
  mint: PublicKey;
  quantumVault: PublicKey;
  holderBps: number;
  rewardsVault?: PublicKey | null;
  referrer?: PublicKey | null;
}): Promise<TransactionInstruction[]> {
  const { sdk, creator, mint } = input;
  const newShareholders = vaultSplitShareholders(input);
  const total = newShareholders.reduce((n, s) => n + s.shareBps, 0);
  if (total !== 10_000) throw new Error('The fee split does not add up to 100 %');
  const createIx = await sdk.createFeeSharingConfig({ creator, mint, pool: null });
  const updateIx = await sdk.updateFeeShares({
    authority: creator,
    mint,
    // Freshly created, the config's only shareholder is the creator at 100 %.
    currentShareholders: [creator],
    newShareholders,
  });
  return [createIx, updateIx];
}
