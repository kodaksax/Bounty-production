// The platform fee a release took, as shown on admin transaction rows (FIN-08).
//
// A v1 release row stores what the helper received in `amount` and the fee in
// `metadata.platform_fee`; the bounty amount is their sum. The fee should be
// PLATFORM_FEE_PERCENT (8%) of that. The server-side check is
// fn_check_release_fee_rates() (supabase/migrations/20261208045259_release_fee_rate_check.sql),
// which files a release_fee_rate_mismatch finding; this only labels the row.
import { PLATFORM_FEE_PERCENT } from '../../supabase/functions/_shared/platform-fee';

/** Releases before this took 5% by design (the 8% switch was 2026-07-12). */
export const FEE_CHECK_SINCE = '2026-07-13T00:00:00Z';

export interface ReleaseFee {
  fee: number;
  /** Fee as a percent of the bounty amount (helper amount + fee), 1 decimal. */
  percent: number;
  /** true when the release is in the checked period and the fee is off by more than a cent. */
  wrongRate: boolean;
}

export function releaseFee(amount: number, platformFee: number | null | undefined, createdAt: string): ReleaseFee | null {
  if (platformFee == null || !Number.isFinite(platformFee)) return null;
  const paid = Math.abs(amount);
  const gross = paid + platformFee;
  if (gross <= 0) return null;
  const expected = Math.round(gross * PLATFORM_FEE_PERCENT) / 100;
  const checked = new Date(createdAt).getTime() >= new Date(FEE_CHECK_SINCE).getTime();
  return {
    fee: platformFee,
    percent: Math.round((platformFee / gross) * 1000) / 10,
    wrongRate: checked && Math.abs(platformFee - expected) > 0.01 + 1e-9,
  };
}

/** "fee $0.50 · 5% (should be 8%)" or "fee $0.80 · 8%". */
export function releaseFeeLabel(fee: ReleaseFee): string {
  const pct = Number.isInteger(fee.percent) ? `${fee.percent}%` : `${fee.percent.toFixed(1)}%`;
  return `fee $${fee.fee.toFixed(2)} · ${pct}${fee.wrongRate ? ` (should be ${PLATFORM_FEE_PERCENT}%)` : ''}`;
}
