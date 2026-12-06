/**
 * `normalizeError` for a failed read (a list, a search, a detail fetch).
 *
 * A read whose answer never arrived (dropped connection, timeout) is a
 * connection problem the user can retry. Two shapes reach the classifier
 * looking like something else:
 *  - supabase-js reports a failed fetch as `{ message: 'TypeError: Network
 *    request failed', details, hint, code: '' }`, and the details/hint fields
 *    read as a database error;
 *  - withTimeout's "Network request timed out after 15000ms" contains "500"
 *    and reads as a server error.
 * Both would show "Something went wrong. We've logged the issue." instead of
 * the connection copy, so transport failures are re-phrased before they are
 * normalized. Everything else goes straight to normalizeError.
 */
import { isAppError, isTransportFailure, normalizeError, type AppError, type ErrorContext } from './app-error';

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

export function normalizeReadError(error: unknown, ctx: Omit<ErrorContext, 'kind'> = {}): AppError {
  const readCtx: ErrorContext = { ...ctx, kind: 'read' };
  if (isAppError(error) || !isTransportFailure(error)) return normalizeError(error, readCtx);
  const original = messageOf(error);
  const rephrased = Object.assign(
    new Error(/network request failed/i.test(original) ? original : `Network request failed: ${original}`),
    { name: 'NetworkError' }
  );
  return { ...normalizeError(rephrased, readCtx), cause: error };
}

/**
 * An Error carrying the AppError's fields, for code paths that throw: callers
 * that show `err.message` get the user copy, and `normalizeError` /
 * `isAppError` recognise it as already normalized.
 */
export function toThrownAppError(appError: AppError): Error & AppError {
  return Object.assign(new Error(appError.message), appError);
}
