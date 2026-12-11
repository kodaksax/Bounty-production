// A release the server is holding for a person to check (release_reviews).
// It is not a failure: nothing was sent, the money is still held, and trying
// again changes nothing. The server's own sentence is what the poster reads.
// Codes: supabase/functions/_shared/release-hold.ts.

export const RELEASE_HELD_CODES = ['release_under_review', 'release_review_rejected'];

export const RELEASE_HELD_TITLE = 'Payment is being checked';

const FALLBACK_MESSAGE =
  'Our team checks some payments before they go out, and this is one of them. The money is still held.';

export class ReleaseUnderReviewError extends Error {
  constructor(message?: string) {
    super(message || FALLBACK_MESSAGE);
    this.name = 'ReleaseUnderReviewError';
  }
}

export function isReleaseHeldCode(code: unknown): boolean {
  return typeof code === 'string' && RELEASE_HELD_CODES.includes(code);
}

// By name, so a mocked or duplicated module still matches.
export function isReleaseUnderReview(err: unknown): err is Error {
  return (err as { name?: unknown } | null)?.name === 'ReleaseUnderReviewError';
}
