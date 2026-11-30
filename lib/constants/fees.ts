import { PLATFORM_FEE_PERCENT } from '../../supabase/functions/_shared/platform-fee';

/**
 * Platform fee — the single client-side source of truth.
 *
 * This MUST equal the rate the server deducts. Since 2026-11-30 it is the
 * same constant: PLATFORM_FEE_PERCENT in supabase/functions/_shared/platform-fee.ts.
 * wallet (v1 release), bounty-payments (v2/v3 release) and web-account
 * (receipts) require the `PLATFORM_FEE_PERCENT` secret to equal it and refuse
 * otherwise; there is no default.
 *
 * 2026-11-04: production deducted 8% from 2026-07-12 while this file said 5%
 * (it was "aligned to the server default" on 09-05 without checking the live
 * secret). The owner confirmed 8% as the rate.
 *
 * 2026-11-09: this file moved to 5% for a planned change, but the production
 * secret stayed at 8, so the app quoted 5% while 8% was deducted.
 *
 * 2026-11-29: the owner confirmed production deducts 8% and the app must say
 * so. Back to 8, taken from the hunter's side (the poster pays the listed
 * price). Before changing this number, check the live secret, not the code
 * default, and change both together.
 *
 * Before this file existed the client kept its own constant at 10% and the
 * FAQ derived its copy from it, so the app told every user the fee was twice
 * what is actually deducted. The fee is money the user is told about before
 * they transact, so a drifting duplicate here is a trust bug, not a cosmetic
 * one.
 *
 * IMPORTANT: this is the *estimate* shown in the UI. Whenever the server has
 * already returned an authoritative `platformFee` for a specific release,
 * display that number instead of recomputing from this constant — the server
 * env can be tuned without a client release.
 */

/**
 * Platform service fee, as a percent (8 = 8%). The same constant the release
 * functions check the PLATFORM_FEE_PERCENT secret against: one value, read
 * from supabase/functions/_shared/platform-fee.ts. A release refuses to run
 * when the secret is missing or differs (2026-11-30).
 */
export { PLATFORM_FEE_PERCENT };

/** Same fee expressed as a rate (0.08). */
export const PLATFORM_FEE_RATE = PLATFORM_FEE_PERCENT / 100;

/** "8%" — for display. Avoids "8.0%" for whole numbers. */
export const PLATFORM_FEE_DISPLAY = `${
  Number.isInteger(PLATFORM_FEE_PERCENT)
    ? PLATFORM_FEE_PERCENT
    : PLATFORM_FEE_PERCENT.toFixed(1)
}%`;

export interface HunterEarnings {
  /** The bounty amount the poster named. */
  gross: number;
  /** Platform service fee deducted on release. */
  fee: number;
  /** What actually lands in the hunter's wallet. */
  net: number;
}

/**
 * Split a bounty amount into what the hunter is quoted, what is deducted, and
 * what they actually receive.
 *
 * Rounds to cents the same way the server does (round the fee, then subtract)
 * so the displayed net matches the credited net rather than drifting a cent.
 *
 * @param amount   Bounty amount in dollars.
 * @param feeCents Optional authoritative fee, in dollars, from the server's
 *                 release response. When supplied it wins over the estimate.
 */
export function calculateHunterEarnings(
  amount: number | null | undefined,
  actualFee?: number | null
): HunterEarnings {
  const gross = Number.isFinite(amount) && (amount as number) > 0 ? Number(amount) : 0;
  // Estimate in integer cents, exactly like supabase/functions/_shared/platform-fee.ts.
  // The previous dollar-float form disagreed with the server on 102 amounts
  // under $1,000 (e.g. $20.70 → $1.03 shown vs $1.04 deducted).
  const fee =
    actualFee != null && Number.isFinite(actualFee)
      ? Math.max(0, Number(actualFee))
      : Math.round((Math.round(gross * 100) * PLATFORM_FEE_PERCENT) / 100) / 100;
  return {
    gross,
    fee,
    net: Math.max(0, Math.round((gross - fee) * 100) / 100),
  };
}

/** Fee actually applied to a completed release, as a percent, for receipts. */
export function effectiveFeePercent(gross: number, fee: number): number {
  if (!Number.isFinite(gross) || gross <= 0) return PLATFORM_FEE_PERCENT;
  return Math.round((fee / gross) * 1000) / 10;
}
