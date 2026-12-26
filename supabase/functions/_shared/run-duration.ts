/**
 * Saying so before a money check gets too slow to finish (#1231).
 *
 * An Edge Function that hasn't answered in 150 seconds is cut off with a 504
 * (supabase.com/docs/guides/functions/limits, "Request idle timeout"). The two
 * scheduled reconciliation runs read Stripe for every payout account, so they
 * slow down as accounts are added, and a run that is cut off checks nothing
 * after that point without anyone hearing about it.
 */
export const REQUEST_TIMEOUT_MS = 150_000;

/** Warn at 60% of the limit, while there is still room to act. */
export const SLOW_RUN_MS = REQUEST_TIMEOUT_MS * 0.6;

/**
 * Details for an `invariant_sweep_failed` warning, or null when the run was
 * quick enough. That type keeps one open row however often it repeats, and
 * shows in the admin console and the findings digest.
 */
export function slowRunDetails(job: string, durationMs: number, accountsChecked: number): Record<string, unknown> | null {
  if (!(durationMs >= SLOW_RUN_MS)) return null;
  return {
    stage: 'run_near_time_limit',
    job,
    durationMs: Math.round(durationMs),
    limitMs: REQUEST_TIMEOUT_MS,
    accountsChecked,
    note: 'This run is getting close to the time limit. Past it, the run stops partway and the remaining accounts are not checked.',
  };
}
