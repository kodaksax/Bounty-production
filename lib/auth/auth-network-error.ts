/**
 * One answer to "did this auth call fail because the server couldn't be
 * reached?" for every auth surface (session refresh, sign-out, password
 * reset, sign-in).
 *
 * auth-js wraps every transport failure (offline, DNS, dropped connection,
 * an aborted request, a 502/503/504 gateway) in `AuthRetryableFetchError`, so
 * that type is the signal for anything auth-js returned. Its message text is
 * never inspected: it differs by platform ("Network request failed" on React
 * Native, "Failed to fetch" in browsers).
 *
 * Values that never went through auth-js (a rejected fetch, an abort, the
 * app's own stage timeout) are checked as transport failures.
 *
 * A network failure says nothing about the session: callers keep it and try
 * again later. Only an answer from the server (invalid or revoked refresh
 * token, wrong password) is definitive.
 */
import { isAuthRetryableFetchError } from '@supabase/supabase-js';

import { isTransportFailure } from '../utils/app-error';
import { isNetworkError, isTimeoutError } from '../utils/auth-errors';

/** Gateway statuses auth-js itself treats as retryable transport failures. */
const GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);

export function isAuthNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  try {
    if (typeof isAuthRetryableFetchError === 'function' && isAuthRetryableFetchError(error)) {
      return true;
    }
  } catch {
    // fall through to the structural checks below
  }

  const e = error as { name?: unknown; code?: unknown; status?: unknown; __isAuthError?: unknown };
  if (e.name === 'AuthRetryableFetchError') return true;
  if (typeof e.status === 'number' && GATEWAY_STATUSES.has(e.status)) return true;

  // Any other auth-js error is an answer from the server, not a lost request.
  if (e.__isAuthError === true) return false;

  return (
    e.code === 'AUTH_STAGE_TIMEOUT' ||
    isTimeoutError(error) ||
    isNetworkError(error) ||
    isTransportFailure(error)
  );
}
