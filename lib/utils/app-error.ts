/**
 * The app's one error shape.
 *
 * `normalizeError` turns anything a catch block can receive (supabase-js
 * PostgrestError/AuthError, the plain objects `invokePayments` throws, Stripe
 * SDK errors, fetch/AbortError, strings) into an `AppError`. It builds on
 * `classifyError` in ./error-messages.ts rather than replacing it, so the
 * existing user copy, ErrorBanner and payment parsers keep working: an
 * AppError is also a valid `UserFriendlyError`.
 *
 * What it adds:
 *  - `category`: the 14-way taxonomy used for logs and the admin errors view.
 *  - `outcome`: 'failed' | 'unknown' | 'cancelled'. A write or payment whose
 *    request may have reached the server before the connection dropped is
 *    'unknown', never 'failed': the UI must check before offering a retry and
 *    must not say whether money moved.
 *  - `diagnostic`, `operation`, `workflow`, `correlationId`, `status`: what an
 *    engineer needs, never shown to the user.
 *
 * Reporting lives in lib/services/monitoring.ts (`reportError`), presentation
 * in lib/utils/present-error.ts. This module has no side effects.
 */

import { generateCorrelationId } from './auth-errors';
import {
  classifyError,
  type ErrorRecoverability,
  type ErrorSeverity,
  type ErrorType,
  type UserFriendlyError,
} from './error-messages';
import { redactString } from './log-redaction';

export type ErrorCategory =
  | 'authentication'
  | 'authorization'
  | 'validation'
  | 'network'
  | 'server'
  | 'database'
  | 'payment'
  | 'storage'
  | 'messaging'
  | 'third_party'
  | 'rate_limit'
  | 'unavailable'
  | 'conflict'
  | 'unknown';

/**
 * - failed: the operation did not happen; trying again is safe if `retryable`.
 * - unknown: it may have happened. Check state before offering another attempt.
 * - cancelled: the user backed out (closed a sheet, dismissed sign-in). Not an
 *   application failure: never logged as one, never shown as an error.
 */
export type ErrorOutcome = 'failed' | 'unknown' | 'cancelled';

/**
 * - read: fetching; a dropped connection simply failed.
 * - write: changes data; a dropped connection after sending leaves the result
 *   unknown unless the request carried an idempotency key.
 * - payment: moves money (charge, transfer, payout, refund). Unknown outcomes
 *   are critical and are never retried blindly.
 */
export type OperationKind = 'read' | 'write' | 'payment';

export interface AppError extends UserFriendlyError {
  readonly name: 'AppError';
  /** Stable, machine-readable. Backend/Stripe/Postgres code when there is one. */
  code: string;
  category: ErrorCategory;
  severity: ErrorSeverity;
  recoverability: ErrorRecoverability;
  outcome: ErrorOutcome;
  /** Technical description for logs. Redacted; never rendered. */
  diagnostic: string;
  operation?: string;
  workflow?: string;
  correlationId: string;
  status?: number;
  /** The value that was thrown, for local debugging. Never sent remotely. */
  cause?: unknown;
  metadata?: Record<string, unknown>;
}

export interface ErrorContext {
  /** e.g. 'bounty.publish', 'wallet.withdraw', 'message.send' */
  operation?: string;
  /** Matches trace-context WorkflowName where possible: 'payment', 'bounty', ... */
  workflow?: string;
  kind?: OperationKind;
  /** The request carried a key the server dedupes on, so resending is safe. */
  idempotent?: boolean;
  /** Category to use when the error itself only says "server" or "unknown". */
  category?: ErrorCategory;
  correlationId?: string;
  /** Workflow-specific copy for failures whose cause the user can't act on. */
  userMessage?: string;
  /** Copy for an unknown outcome; defaults depend on `kind`. */
  unknownOutcomeMessage?: string;
  metadata?: Record<string, unknown>;
}

const TYPE_TO_CATEGORY: Record<ErrorType, ErrorCategory> = {
  network: 'network',
  validation: 'validation',
  authentication: 'authentication',
  authorization: 'authorization',
  payment: 'payment',
  state_conflict: 'conflict',
  rate_limit: 'rate_limit',
  not_found: 'unavailable',
  server: 'server',
  navigation: 'unknown',
  database: 'database',
  unknown: 'unknown',
};

/** Categories whose cause the user can't fix; `userMessage` replaces their copy. */
const OPAQUE_CATEGORIES = new Set<ErrorCategory>([
  'network',
  'server',
  'database',
  'unknown',
  'third_party',
  'storage',
  'messaging',
]);

/** Categories that may be narrowed by the caller's `category` hint. */
const HINTABLE_CATEGORIES = new Set<ErrorCategory>(['server', 'database', 'unknown']);

export const COPY = {
  network: "We couldn't connect. Check your internet connection and try again.",
  timeout: "This is taking longer than it should. Check your connection and try again.",
  sessionExpired: 'Your session has expired. Please sign in again to continue.',
  unexpected: "Something went wrong. We've logged the issue. Please try again.",
  unknownWrite:
    "We couldn't confirm this was saved. Refresh to check before trying again.",
  // Says nothing about whether money moved: that is exactly what we don't know.
  unknownPayment:
    "We couldn't confirm this payment yet. Check your wallet before trying again.",
} as const;

export function isAppError(value: unknown): value is AppError {
  return !!value && typeof value === 'object' && (value as { name?: unknown }).name === 'AppError';
}

function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.message === 'string') return v.message;
    if (typeof v.error === 'string') return v.error;
    if (typeof v.error_description === 'string') return v.error_description;
  }
  return '';
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as Record<string, any>;
  const status = e.status ?? e.statusCode ?? e.context?.status;
  const n = typeof status === 'string' ? Number(status) : status;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * The user closed a sheet or a sign-in prompt. Stripe RN reports `Canceled`,
 * expo-apple-authentication `ERR_REQUEST_CANCELED`, Google Sign-In
 * `SIGN_IN_CANCELLED` (Android status 12501), expo-auth-session `dismiss`.
 */
export function isUserCancellation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as Record<string, unknown>;
  const code = String(e.code ?? e.type ?? '');
  if (
    ['Canceled', 'Cancelled', 'ERR_REQUEST_CANCELED', 'ERR_CANCELED', 'SIGN_IN_CANCELLED', '12501', 'cancel', 'dismiss'].includes(
      code
    )
  ) {
    return true;
  }
  return /\b(user (cancel+ed|canceled|aborted)|cancel+ed by (the )?user)\b/i.test(str(error));
}

/** PostgREST could not find the RPC (not deployed to this database yet). */
export function isMissingFunction(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return code === 'PGRST202' || code === '42883';
}

/** Timeouts, aborts and dropped connections: the server's answer never arrived. */
export function isTransportFailure(error: unknown): boolean {
  if (!error) return false;
  const e = (typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const name = String(e.name ?? '');
  const code = String(e.code ?? '');
  const type = String(e.type ?? '');
  const message = str(error);
  return (
    type === 'network_error' ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    name === 'NetworkError' ||
    ['TIMEOUT', 'NETWORK_ERROR', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'OFFLINE'].includes(code) ||
    /network request failed|failed to fetch|load failed|timed? ?out|aborted|socket hang up|connection (was )?(lost|reset|interrupted)/i.test(
      message
    )
  );
}

/**
 * True when the failure happened before anything was sent, so no outcome is
 * in doubt: the NetInfo pre-check in ensureNetworkConnectivity, an explicit
 * OFFLINE code, or a refused connection.
 */
function failedBeforeSending(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as Record<string, unknown>;
  const code = String(e.code ?? '');
  return (
    code === 'OFFLINE' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    (e.name === 'NetworkError' && /no internet connection|not reachable/i.test(str(error)))
  );
}

function diagnosticOf(error: unknown, status?: number): string {
  const e = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const parts = [
    typeof e.name === 'string' && e.name !== 'Error' ? e.name : undefined,
    typeof e.code === 'string' || typeof e.code === 'number' ? `code=${e.code}` : undefined,
    status ? `status=${status}` : undefined,
    str(error) || (typeof error === 'string' ? error : undefined),
    typeof e.details === 'string' ? `details=${e.details}` : undefined,
    typeof e.hint === 'string' ? `hint=${e.hint}` : undefined,
  ].filter(Boolean);
  return redactString(parts.join(' ') || 'no error detail', 600);
}

function requestIdOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as Record<string, unknown>;
  for (const key of ['correlationId', 'requestId', 'request_id']) {
    if (typeof e[key] === 'string' && (e[key] as string).length > 0) return e[key] as string;
  }
  return undefined;
}

/**
 * Reads the JSON body of a supabase-js `FunctionsHttpError` (whose `message`
 * is only "Edge Function returned a non-2xx status code") so the server's
 * code, message and request id reach `normalizeError`. Returns the input
 * unchanged for anything else. Never throws.
 */
export async function unwrapFunctionsError(error: unknown): Promise<unknown> {
  try {
    const e = error as { name?: string; context?: any; message?: string } | null;
    if (!e || e.name !== 'FunctionsHttpError' || !e.context) return error;
    const response = e.context;
    const status: number | undefined = typeof response.status === 'number' ? response.status : undefined;
    let body: any = null;
    try {
      body = typeof response.clone === 'function' ? await response.clone().json() : await response.json();
    } catch {
      body = null;
    }
    return {
      name: 'FunctionsHttpError',
      status,
      code: typeof body?.code === 'string' ? body.code : status ? String(status) : undefined,
      message: (body && (body.error || body.message)) || e.message,
      requestId: typeof body?.requestId === 'string' ? body.requestId : undefined,
    };
  } catch {
    return error;
  }
}

/**
 * Normalizes any thrown value into an AppError. Pure: does not log or report.
 */
export function normalizeError(error: unknown, ctx: ErrorContext = {}): AppError {
  if (isAppError(error)) {
    return {
      ...error,
      operation: error.operation ?? ctx.operation,
      workflow: error.workflow ?? ctx.workflow,
      metadata: ctx.metadata ? { ...error.metadata, ...ctx.metadata } : error.metadata,
    };
  }

  const status = statusOf(error);
  const correlationId =
    ctx.correlationId ?? requestIdOf(error) ?? generateCorrelationId(ctx.workflow || 'err');
  const diagnostic = diagnosticOf(error, status);
  const base = {
    name: 'AppError' as const,
    diagnostic,
    operation: ctx.operation,
    workflow: ctx.workflow,
    correlationId,
    status,
    cause: error,
    metadata: ctx.metadata,
  };

  if (isUserCancellation(error)) {
    return {
      ...base,
      type: 'unknown',
      code: 'user_cancelled',
      category: ctx.category ?? 'unknown',
      severity: 'info',
      recoverability: 'user_actionable',
      outcome: 'cancelled',
      title: 'Cancelled',
      message: 'Nothing was changed.',
      retryable: true,
    };
  }

  const kind = ctx.kind ?? 'read';
  const transport = isTransportFailure(error);

  // The request may have landed. Say so, and don't offer a blind retry.
  if (transport && kind !== 'read' && !failedBeforeSending(error)) {
    const payment = kind === 'payment';
    return {
      ...base,
      type: 'network',
      code: 'outcome_unknown',
      category: payment ? 'payment' : (ctx.category ?? 'network'),
      severity: payment ? 'critical' : 'warning',
      recoverability: payment ? 'payment_critical' : 'recoverable',
      outcome: 'unknown',
      title: payment ? 'Not confirmed yet' : 'Not confirmed',
      message: ctx.unknownOutcomeMessage ?? (payment ? COPY.unknownPayment : COPY.unknownWrite),
      action: payment ? 'Check status' : 'Refresh',
      retryable: !payment && ctx.idempotent === true,
    };
  }

  // A read, or a request refused before it was sent, whose answer never
  // arrived is a connection problem whatever the wrapper's text says:
  // withTimeout's "Network request timed out after 15000ms" contains "500",
  // and supabase-js wraps a failed fetch with details/hint fields that read
  // as a database error.
  if (transport) {
    const e = (error && typeof error === 'object' ? error : {}) as { code?: unknown };
    const timedOut = /timed? ?out|timeout/i.test(diagnostic);
    return {
      ...base,
      type: 'network',
      code: typeof e.code === 'string' && e.code ? e.code : 'network_error',
      category: 'network',
      severity: 'warning',
      recoverability: 'recoverable',
      outcome: 'failed',
      title: timedOut ? 'Request Timeout' : 'Connection Error',
      message: ctx.userMessage ?? (timedOut ? COPY.timeout : COPY.network),
      action: 'Try again',
      retryable: true,
    };
  }

  const classified = classifyError(error);
  let category = TYPE_TO_CATEGORY[classified.type];
  if (status === 409) category = 'conflict';
  else if (status === 410) category = 'unavailable';
  if (ctx.category && HINTABLE_CATEGORIES.has(category)) category = ctx.category;

  let severity: ErrorSeverity = classified.severity;
  if (category === 'validation' || category === 'unavailable') severity = 'info';
  // A declined card is the payer's to fix, not an incident. Payment-service
  // and server faults stay at the classified severity.
  if (category === 'payment' && classified.type === 'payment') severity = 'warning';
  if (category === 'payment' && kind === 'payment' && status !== undefined && status >= 500) {
    severity = 'critical';
  }

  let title = classified.title;
  let message = classified.message;
  let action = classified.action;
  if (classified.type === 'network') {
    message = /timed? ?out|timeout|taking too long/i.test(diagnostic) ? COPY.timeout : COPY.network;
    action = 'Try again';
  } else if (classified.type === 'authentication') {
    message = COPY.sessionExpired;
    action = 'Sign in';
  } else if (classified.type === 'unknown' || classified.type === 'server' || classified.type === 'database') {
    message = COPY.unexpected;
    action = 'Try again';
  }
  if (ctx.userMessage && OPAQUE_CATEGORIES.has(category)) {
    message = ctx.userMessage;
  }
  if (title === 'Something Went Wrong' || title === 'Service Error' || title === 'Server Error') {
    title = 'Something went wrong';
  }

  return {
    ...base,
    type: classified.type,
    code: classified.code,
    category,
    severity,
    recoverability: classified.recoverability,
    outcome: 'failed',
    title,
    message,
    action,
    retryable: classified.retryable,
  };
}

/**
 * For results that come back as a value rather than a throw: supabase-js
 * `{ error }`, an edge function's `{ success: false, error }`. Returns null
 * when there is nothing to normalize.
 */
export function errorFromResult(
  result: { error?: unknown; success?: boolean } | null | undefined,
  ctx: ErrorContext = {}
): AppError | null {
  if (!result) return normalizeError(new Error('Empty response'), ctx);
  if (result.error) return normalizeError(result.error, ctx);
  if (result.success === false) return normalizeError(new Error('Operation reported failure'), ctx);
  return null;
}
