/**
 * The platform fee percent for a release. Throws when STRIPE_PLATFORM_FEE_PERCENT
 * is unset or not a percent, so a missing setting stops the release instead of
 * moving money at a rate the app never showed. The app shows the value in
 * supabase/functions/_shared/platform-fee.ts (8%).
 *
 * 2026-11-30: replaces the `|| 5` / default-5 fallbacks (Whole-Job Test rerun:
 * staging deducted an old 5% default while the app said 8%).
 */
export function requirePlatformFeePercent(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 100) {
    throw new Error(
      'STRIPE_PLATFORM_FEE_PERCENT is not set. Set it to the fee the app shows before releasing payments.'
    );
  }
  return value;
}
