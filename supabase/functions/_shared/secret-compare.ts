/**
 * Constant-time comparison for secrets, tokens and API keys.
 *
 * `===` / `!==` on a secret returns at the first differing character, so the
 * response time leaks how many leading characters of a guess were right. Every
 * place an edge function checks a presented credential (service-role bearer,
 * cron secrets, webhook secrets) uses these helpers instead (SEC-11).
 *
 * Pure (no Deno globals), so jest can exercise it.
 */

const encoder = new TextEncoder();

/**
 * Equality that takes the same time for every input of the same length, and
 * costs the same for a length mismatch as for a same-length miss: it always
 * walks max(len(a), len(b)) bytes and folds the length difference into the
 * result. Non-strings are never equal.
 */
export function timingSafeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Whether `presented` equals `secret`. An unset or empty secret never matches. */
export function secretMatches(presented: string | null | undefined, secret: string | null | undefined): boolean {
  if (!secret) return false;
  return timingSafeEqual(presented ?? '', secret);
}

/** The token after `Bearer `, or '' when the header is absent or not a Bearer header. */
export function bearerToken(authHeader: string | null | undefined): string {
  return typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
}

/** Whether an Authorization header is exactly `Bearer <secret>`. An unset secret never matches. */
export function bearerMatchesSecret(authHeader: string | null | undefined, secret: string | null | undefined): boolean {
  if (!secret) return false;
  return timingSafeEqual(authHeader ?? '', `Bearer ${secret}`);
}
