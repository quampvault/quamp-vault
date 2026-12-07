/**
 * The other shareholders a launch on the site can have, next to the vault.
 * A plain launch has none: the vault gets 100 %.
 */

/** Share of the creator fees that goes to a coin's holders, in basis points. */
export const HOLDER_BPS_STEPS = [0, 2_500, 5_000, 7_500, 10_000] as const;
export type HolderBps = (typeof HOLDER_BPS_STEPS)[number];

export function isHolderBpsStep(v: number): v is HolderBps {
  return (HOLDER_BPS_STEPS as readonly number[]).includes(v);
}

/** Share paid to a referrer when holder rewards are on, in basis points (capped at 20 %). */
export const REFERRAL_BPS = Math.max(0, Math.min(2_000, Number(process.env.REFERRAL_BPS ?? 500) || 0));
