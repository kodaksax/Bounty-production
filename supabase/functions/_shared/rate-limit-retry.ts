/**
 * Retry a provider call that was refused for rate limiting (HTTP 429).
 *
 * Resend allows a few requests per second per team. A nearby-bounty dispatch
 * sends one email per hunter back to back, and other emails share the same
 * budget, so bursts were refused: on 2026-12-21 Resend answered 429 to most
 * sends at 17:09, 20:58 and 22:59 UTC, and those hunters never got the email
 * (notification_failed "Email provider outcome unknown").
 *
 * A 429 means the provider did not take the request, so sending it again
 * cannot make a duplicate. Waits what the provider asks (`retry-after`,
 * seconds) or a short backoff, capped so a caller's own timeout still holds.
 * Any other status, and the last 429, is returned to the caller unchanged.
 *
 * No imports, so jest can exercise it directly.
 */
export type RateLimitRetryOptions = {
  /** Extra attempts after the first. */
  retries?: number;
  /** Longest single wait, ms. */
  maxWaitMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How long the provider asked to wait, in ms, or null when it did not say. */
export function retryAfterMs(response: { headers?: { get(name: string): string | null } }): number | null {
  const raw = response.headers?.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

export async function withRateLimitRetry<R extends { status: number; headers?: { get(name: string): string | null } }>(
  send: () => Promise<R>,
  options: RateLimitRetryOptions = {}
): Promise<R> {
  const retries = options.retries ?? 3;
  const maxWaitMs = options.maxWaitMs ?? 4000;
  const sleep = options.sleep ?? defaultSleep;

  let response = await send();
  for (let attempt = 1; attempt <= retries && response.status === 429; attempt++) {
    const asked = retryAfterMs(response);
    // Backoff with jitter when the provider gives no hint, so parallel
    // senders refused together don't all come back on the same tick.
    const fallback = 600 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
    await sleep(Math.min(maxWaitMs, asked ?? fallback));
    response = await send();
  }
  return response;
}
