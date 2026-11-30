/**
 * The platform fee split, in integer cents — the single server-side rule.
 *
 * Why this exists (2026-11-04 Stripe dev-workflow audit): v1 (wallet /release)
 * and v2 (bounty-payments /release) computed the fee in floating-point dollars,
 *     Math.round(((amount * pct) / 100) * 100) / 100
 * while v3 and the web receipt (web-account/logic.ts hunterNetCents) used
 * integer cents. Float error makes the dollar form round half-cents DOWN:
 * $11.50 → 11.5*5/100*100 = 57.49999… → fee $0.57, where the cents form gives
 * 575/10 = 57.5 → $0.58. 286 of the 100,000 amounts from $0.01 to $1,000
 * disagreed, including whole-dollar-and-a-half amounts like $20.50 and $99.50.
 * The receipt therefore showed a different fee and net than was credited.
 *
 * Rule: convert the amount to whole cents once, round the fee (half up) to a
 * whole cent, and the hunter receives the remainder. Fee + net always equals
 * the amount exactly.
 */

/**
 * THE platform fee percent: the one number the app shows and the functions
 * deduct. The app imports it from here (lib/constants/fees.ts), so there is
 * no second copy to drift.
 *
 * 8%, taken from the helper's side: the rate production deducts (owner,
 * 2026-11-29). To change it, change this number AND the PLATFORM_FEE_PERCENT
 * secret in every project, then ship the app: a release refuses to run while
 * the two disagree.
 */
export const PLATFORM_FEE_PERCENT = 8;

/**
 * Why the fee is a required secret that must match, not a default
 * (Whole-Job Test rerun, 2026-11-29): staging's functions were deployed on
 * 2026-10-09 with an old 5% default and no secret set, so they silently
 * deducted 5% while the app said 8%. Helpers saw "You earned $23" beside a
 * $23.75 release. A missing or different setting now stops the release with
 * an error instead of moving money at a rate nobody was shown.
 */
export type PlatformFeeSetting =
  | { ok: true; percent: number }
  | { ok: false; code: 'platform_fee_not_configured' | 'platform_fee_mismatch'; message: string };

/** Reads the PLATFORM_FEE_PERCENT secret. Never falls back to a default. */
export function readPlatformFeeSetting(raw: string | undefined | null): PlatformFeeSetting {
  const text = (raw ?? '').trim();
  if (!text) {
    return {
      ok: false,
      code: 'platform_fee_not_configured',
      message: `PLATFORM_FEE_PERCENT is not set. Set it to ${PLATFORM_FEE_PERCENT} (the fee the app shows).`,
    };
  }
  const percent = Number(text);
  if (!Number.isFinite(percent) || percent < 0 || percent >= 100) {
    return {
      ok: false,
      code: 'platform_fee_not_configured',
      message: `PLATFORM_FEE_PERCENT is "${text}", not a percent. Set it to ${PLATFORM_FEE_PERCENT}.`,
    };
  }
  if (percent !== PLATFORM_FEE_PERCENT) {
    return {
      ok: false,
      code: 'platform_fee_mismatch',
      message: `PLATFORM_FEE_PERCENT is ${percent} but the app shows ${PLATFORM_FEE_PERCENT}%. Change both together.`,
    };
  }
  return { ok: true, percent };
}

/** Thrown by platformFeePercentFromEnv when the setting is missing or wrong. */
export class PlatformFeeSettingError extends Error {
  code: 'platform_fee_not_configured' | 'platform_fee_mismatch';
  constructor(setting: Extract<PlatformFeeSetting, { ok: false }>) {
    super(setting.message);
    this.name = 'PlatformFeeSettingError';
    this.code = setting.code;
  }
}

/** The fee percent from the PLATFORM_FEE_PERCENT secret; throws if it is missing or wrong. */
export function platformFeePercentFromEnv(raw: string | undefined | null): number {
  const setting = readPlatformFeeSetting(raw);
  if (!setting.ok) throw new PlatformFeeSettingError(setting);
  return setting.percent;
}

/**
 * What a release endpoint says when it refuses over the fee setting. Plain
 * words for whoever sees it; the code and the log carry the detail.
 */
export const PLATFORM_FEE_REFUSAL_MESSAGE =
  "We can't send this payment right now. Nothing was charged or moved. Please try again later.";

export interface PlatformFeeSplit {
  amountCents: number;
  feeCents: number;
  hunterCents: number;
}

/** Splits an amount already in integer cents. */
export function splitPlatformFeeCents(amountCents: number, feePercent: number): PlatformFeeSplit {
  const cents = Math.round(Number(amountCents) || 0);
  const feeCents = Math.round((cents * feePercent) / 100);
  return { amountCents: cents, feeCents, hunterCents: cents - feeCents };
}

/**
 * Splits a dollar amount (as stored in numeric columns) and returns dollars
 * for the existing dollar-denominated ledgers. The arithmetic is in cents; the
 * division back to dollars is exact to two decimals.
 */
export function splitPlatformFeeDollars(
  amountDollars: number,
  feePercent: number
): { platformFee: number; hunterAmount: number; feeCents: number; hunterCents: number } {
  const split = splitPlatformFeeCents(Math.round(Number(amountDollars || 0) * 100), feePercent);
  return {
    platformFee: split.feeCents / 100,
    hunterAmount: split.hunterCents / 100,
    feeCents: split.feeCents,
    hunterCents: split.hunterCents,
  };
}
