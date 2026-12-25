/**
 * A heads-up before a helper offers to do an in-person job far from them
 * (overnight audit, 2026-12-13).
 *
 * Production, real outside posters, last 90 days: 266 offers on 23 jobs, no
 * hire. Of the in-person offers whose distance was measured, 26 of 36 came
 * from more than 100 miles away (median ~800). A poster who opens their
 * offers and finds strangers from other states stops trusting the list, and
 * the one local helper is buried under them.
 *
 * Nothing is blocked: some people do travel, and the poster still sees the
 * distance and the "Not nearby" group (lib/utils/applicant-distance.ts). The
 * helper is only asked once, after "Send offer", whether they can really get
 * there. Nearby and online offers send without a dialog.
 *
 * Same line as the server's is_far (20261019200000): over 50 miles.
 */

export const FAR_OFFER_MILES = 50;

/**
 * Whole miles to show when the job is in person and further than
 * FAR_OFFER_MILES from the helper; null otherwise (online job, unknown or
 * close distance).
 */
export function farOfferMiles(
  workType: string | null | undefined,
  distanceMiles: number | null | undefined
): number | null {
  if (workType === 'online') return null;
  if (typeof distanceMiles !== 'number' || !Number.isFinite(distanceMiles)) return null;
  if (distanceMiles <= FAR_OFFER_MILES) return null;
  return Math.round(distanceMiles);
}
