/**
 * Auth-specific fetch wrapper with a hard per-request timeout.
 *
 * Background
 * ----------
 * auth-js issues token refreshes inside `getSession()` with no fetch timeout
 * of its own, retrying with exponential backoff for up to 30 s
 * (AUTO_REFRESH_TICK_DURATION_MS). React Native's platform default (~60 s) is
 * even longer. While a refresh is in-flight auth-js holds `lockAcquired`, so
 * every other auth call queues behind it in `_acquireLock`. The production
 * failure mode was: cold start → expired session → refresh stalls → 15 s
 * AUTH_TIMEOUT fires → user sees sign-in screen → sign-in sits in queue behind
 * dead refresh → sign-in also times out.
 *
 * This wrapper breaks the cascade: the stalled refresh fails fast (6 s),
 * retries once, and releases the lock before the outer auth-stage budget is
 * exhausted.
 *
 * Design decisions
 * ----------------
 * - /auth/v1/* URLs get the short budget above. PostgREST reads (GET/HEAD on
 *   /rest/v1/*) get a long one, READ_FETCH_TIMEOUT_MS: React Native's Android
 *   client sets its connect/read/write timeouts to 0, so a read on a stalled
 *   connection never settled and the screen kept its skeleton for good. The
 *   budget is well past the database's own statement timeout, so it only ends
 *   requests that were never going to answer.
 * - Writes, RPCs (POST), Storage and Edge Functions keep the platform
 *   default: they can be legitimately long, and giving up on a write says
 *   nothing about whether the server did it.
 * - One 6 s retry gives a transient network stall a second chance without
 *   trapping the auth lock behind the former 15 s request budget.
 * - A caller-supplied signal is forwarded so auth-js's own cancellations are
 *   not swallowed by our controller.
 *
 * Telemetry
 * ---------
 * Logs a local diagnostic trace (not PostHog — this is an internal network
 * trace, not a product funnel event) for every /auth/v1/* request:
 *   AUTH_TOKEN_REQUEST_STARTED   – request begins
 *   AUTH_TOKEN_REQUEST_COMPLETED – request settled (success or HTTP error)
 *   AUTH_TOKEN_REQUEST_ABORTED   – request was cancelled by timeout or caller
 *
 * Each trace includes: url_path (no query params), elapsed_ms, aborted,
 * timed_out, http_status (if available), and whether a refresh grant was used.
 */

import { logger } from './error-logger';

/** Milliseconds before a GoTrue (/auth/v1/*) fetch is aborted. */
export const AUTH_FETCH_TIMEOUT_MS = 6_000;
export const AUTH_FETCH_MAX_ATTEMPTS = 2;
/** Milliseconds before a PostgREST read (GET/HEAD /rest/v1/*) is given up on. */
export const READ_FETCH_TIMEOUT_MS = 20_000;

/**
 * Returns true when `url` targets the Supabase GoTrue service.
 * Used to decide whether the per-request timeout applies.
 */
export function isAuthUrl(url: unknown): boolean {
  return typeof url === 'string' && url.includes('/auth/v1/');
}

/** True for a PostgREST read: safe to abandon, because it changes nothing. */
export function isRestRead(url: unknown, method: string): boolean {
  return (
    typeof url === 'string' &&
    url.includes('/rest/v1/') &&
    (method === 'GET' || method === 'HEAD')
  );
}

/**
 * One attempt, bounded by READ_FETCH_TIMEOUT_MS. The clock covers connecting
 * and waiting for the response to start (the stall that never ended on
 * Android) and stops when the headers arrive. A body that stalls after that is
 * not bounded: reading it would mean cloning every response. It applies on every
 * platform, so on iOS (platform default 60 s) and web a read slower than this
 * now fails where it used to finish. The caller gets an ordinary
 * network error ("timed out"), which the read-error copy already explains and
 * offers to retry. No automatic resend: the screen owns the retry.
 */
async function fetchReadWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init.signal as AbortSignal | undefined;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, READ_FETCH_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener?.('abort', onCallerAbort);

  try {
    return await fetch(input as any, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      throw Object.assign(new Error('Network request timed out'), { name: 'NetworkError' });
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener?.('abort', onCallerAbort);
  }
}

/** Emit a structured local diagnostic trace (best-effort — never throws). */
function emitAuthFetchEvent(eventName: string, properties: Record<string, unknown>): void {
  try {
    logger.info(`[auth-fetch:${eventName}]`, properties);
  } catch {
    // Telemetry must never interrupt auth flow.
  }
}

/** Strip query params from a URL path so tokens/credentials are never logged. */
function safeUrlPath(url: unknown): string {
  if (typeof url !== 'string') return 'unknown';
  try {
    return new URL(url).pathname;
  } catch {
    return url.split('?')[0] ?? 'unknown';
  }
}

/**
 * Drop-in replacement for `fetch` that adds an AbortController-backed timeout
 * to every GoTrue (/auth/v1/*) request and, with a longer budget, to every
 * PostgREST read. Everything else is forwarded unchanged so long-running
 * operations like image uploads are unaffected.
 *
 * Pass this as the `global.fetch` option when calling `createClient`.
 */
export function authFetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const url = typeof input === 'string' ? input : (input as Request)?.url;

  const method = String(init?.method ?? (input as Request)?.method ?? 'GET').toUpperCase();

  if (!isAuthUrl(url)) {
    if (isRestRead(url, method)) return fetchReadWithTimeout(input, init);
    // Pass through without modification.
    return fetch(input as any, init);
  }

  const startedAt = Date.now();
  const urlPath = safeUrlPath(url);
  const isRefreshGrant = typeof url === 'string' && url.includes('grant_type=refresh_token');

  emitAuthFetchEvent('AUTH_TOKEN_REQUEST_STARTED', {
    url_path: urlPath,
    is_refresh_grant: isRefreshGrant,
    started_at: new Date(startedAt).toISOString(),
  });

  const callerSignal: AbortSignal | undefined = init?.signal as AbortSignal | undefined;
  // Only requests that are safe to send twice are retried after a timeout:
  // reads, and the refresh grant (GoTrue's refresh-token reuse window makes a
  // replay return the same session). A timed-out POST to /otp, /signup,
  // /verify, /recover or a password grant may already have been handled, and
  // resending it invalidates the first code, re-sends mail, or fails a verify
  // that succeeded.
  const safeToRetry = method === 'GET' || method === 'HEAD' || isRefreshGrant;

  const attemptFetch = async (attempt: number): Promise<Response> => {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, AUTH_FETCH_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort();

    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener?.('abort', onCallerAbort);
    }

    try {
      const response = await fetch(input as any, { ...init, signal: controller.signal });
      emitAuthFetchEvent('AUTH_TOKEN_REQUEST_COMPLETED', {
        url_path: urlPath,
        is_refresh_grant: isRefreshGrant,
        attempt,
        elapsed_ms: Date.now() - startedAt,
        http_status: response.status,
        aborted: false,
        timed_out: false,
      });
      return response;
    } catch (err: any) {
      const isAbort = err?.name === 'AbortError' || err?.name === 'DOMException';
      emitAuthFetchEvent('AUTH_TOKEN_REQUEST_ABORTED', {
        url_path: urlPath,
        is_refresh_grant: isRefreshGrant,
        attempt,
        elapsed_ms: Date.now() - startedAt,
        aborted: isAbort,
        timed_out: timedOut,
        caller_aborted: callerSignal?.aborted ?? false,
        error_name: err?.name,
      });
      if (safeToRetry && timedOut && !callerSignal?.aborted && attempt < AUTH_FETCH_MAX_ATTEMPTS) {
        return attemptFetch(attempt + 1);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      callerSignal?.removeEventListener?.('abort', onCallerAbort);
    }
  };

  return attemptFetch(1);
}
