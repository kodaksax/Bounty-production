import { Platform } from 'react-native';
import { supabase } from '../supabase';
import type { AppError } from '../utils/app-error';
import { redactMetadata, redactString } from '../utils/log-redaction';

// Simple in-memory dedupe to curb repetitive log spam in terminal
const lastInfo: { message: string; time: number } = { message: '', time: 0 };
const lastError: { message: string; time: number } = { message: '', time: 0 };
const DEDUPE_WINDOW_MS = 2000; // suppress identical messages repeated within 2s
const verboseClientLogs = process.env.EXPO_PUBLIC_LOG_CLIENT_VERBOSE === '1';

type LogLevel = 'info' | 'warn' | 'error';

// Metadata is redacted (tokens, card numbers, emails, phone numbers) before it
// leaves the device: callers pass whole error objects and responses here.
async function writeClientLog(level: LogLevel, message: string, metadata: Record<string, unknown>) {
  try {
    await (supabase as any).rpc('write_client_log', {
      p_level: level,
      p_message: redactString(message, 1000),
      p_metadata: metadata,
    });
  } catch {
    // swallow - we don't want monitoring failures to break app logic
  }
}

export async function logClientError(message: string, metadata?: Record<string, any>) {
  // In test environments avoid emitting async logs which can run after
  // Jest has finished and cause "Cannot log after tests are done".
  if (process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  const isDuplicate =
    !verboseClientLogs && message === lastError.message && now - lastError.time < DEDUPE_WINDOW_MS;
  lastError.message = message;
  lastError.time = now;
  if (isDuplicate) return; // skip console + remote insert
  const safeMeta = redactMetadata(metadata);
  await writeClientLog('error', message, safeMeta);

  // Always output to console too - use the safe serialized metadata we built above
  try {
    console.error(
      '[client_log]',
      message,
      Object.keys(safeMeta).length ? JSON.stringify(safeMeta) : undefined
    );
  } catch {}
}

export async function logClientInfo(message: string, metadata?: Record<string, any>) {
  // No-op during tests to avoid async console logs interfering with Jest
  if (process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  const isDuplicate =
    !verboseClientLogs && message === lastInfo.message && now - lastInfo.time < DEDUPE_WINDOW_MS;
  lastInfo.message = message;
  lastInfo.time = now;
  if (isDuplicate) return;
  const safeMeta = redactMetadata(metadata);
  await writeClientLog('info', message, safeMeta);
  // Also log to console in development for debugging
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.log(
      '[client_log]',
      message,
      Object.keys(safeMeta).length ? JSON.stringify(safeMeta) : undefined
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Structured error reports
// ─────────────────────────────────────────────────────────────────────────────

/** What happened after the error, from the user's side. */
export type RecoveryOutcome =
  | 'retry_offered'
  | 'auto_retry'
  | 'retried_ok'
  | 'gave_up'
  | 'redirected_to_sign_in'
  | 'status_check_offered'
  | 'none';

export interface ErrorReportOptions {
  /** Route or component that showed (or swallowed) the error. */
  screen?: string;
  recovery?: RecoveryOutcome;
  /**
   * PostHog already has it (uncaught exceptions are autocaptured in
   * lib/posthog.ts; error boundaries call captureException themselves).
   */
  alreadyCaptured?: boolean;
}

/**
 * Operational priority, matching the audit scale: P0 money, security or data
 * integrity; P1 a core action failed; P2 degraded; P3 expected/handled.
 */
export type ErrorPriority = 'P0' | 'P1' | 'P2' | 'P3';

export function priorityOf(error: Pick<AppError, 'severity'>): ErrorPriority {
  switch (error.severity) {
    case 'critical':
      return 'P0';
    case 'error':
      return 'P1';
    case 'warning':
      return 'P2';
    default:
      return 'P3';
  }
}

export interface ErrorReport {
  level: LogLevel;
  message: string;
  metadata: Record<string, unknown>;
}

const APP_ENVIRONMENT = process.env.EXPO_PUBLIC_ENVIRONMENT || 'development';

/**
 * The client_logs row for an AppError. Every field is either a fixed
 * vocabulary value or already redacted, so the row can be shown to an admin.
 */
export function buildErrorReport(error: AppError, options: ErrorReportOptions = {}, suppressed = 0): ErrorReport {
  const priority = priorityOf(error);
  const where = `${error.workflow ?? 'app'}.${error.operation ?? 'unspecified'}`;
  return {
    level: error.severity === 'critical' || error.severity === 'error' ? 'error' : 'warn',
    message: `[${priority}] ${where} ${error.code}`,
    metadata: {
      schema: 'app_error_v1',
      code: error.code,
      category: error.category,
      severity: error.severity,
      priority,
      outcome: error.outcome,
      workflow: error.workflow ?? null,
      operation: error.operation ?? null,
      screen: options.screen ?? null,
      correlation_id: error.correlationId,
      status: error.status ?? null,
      retryable: error.retryable,
      recovery: options.recovery ?? null,
      diagnostic: redactString(error.diagnostic, 600),
      environment: APP_ENVIRONMENT,
      platform: Platform.OS,
      suppressed_since_last: suppressed,
      context: redactMetadata(error.metadata),
    },
  };
}

const REPORT_DEDUPE_MS = 30_000;
const recentReports = new Map<string, { at: number; suppressed: number }>();

/**
 * Returns the number of identical reports suppressed since the last one that
 * went out, or -1 when this one should be suppressed too. Identical means
 * same code, operation and outcome within 30 s: a retry loop or a re-render
 * must not write a row per attempt.
 */
export function takeReportSlot(error: AppError, now = Date.now()): number {
  const key = `${error.code}|${error.workflow ?? ''}|${error.operation ?? ''}|${error.outcome}`;
  const previous = recentReports.get(key);
  if (previous && now - previous.at < REPORT_DEDUPE_MS) {
    previous.suppressed += 1;
    return -1;
  }
  recentReports.set(key, { at: now, suppressed: 0 });
  if (recentReports.size > 200) {
    for (const [k, v] of recentReports) {
      if (now - v.at >= REPORT_DEDUPE_MS) recentReports.delete(k);
    }
  }
  return previous?.suppressed ?? 0;
}

/**
 * Records a handled error. Expected outcomes (user cancellations, validation,
 * not-found) stay local: they are not incidents. Warnings go to client_logs;
 * errors and critical failures also go to PostHog error tracking with the same
 * correlation id. Never throws and never awaits on the caller's path.
 */
export function reportError(error: AppError, options: ErrorReportOptions = {}): void {
  try {
    if (error.outcome === 'cancelled' || error.severity === 'info') {
      if (typeof __DEV__ !== 'undefined' && __DEV__ && process.env.NODE_ENV !== 'test') {
        console.log('[error:expected]', error.code, error.operation ?? '', error.diagnostic);
      }
      return;
    }
    if (process.env.NODE_ENV === 'test') return;

    const suppressed = takeReportSlot(error);
    if (suppressed < 0) return;

    const report = buildErrorReport(error, options, suppressed);
    void writeClientLog(report.level, report.message, report.metadata);

    if (!options.alreadyCaptured && (error.severity === 'critical' || error.severity === 'error')) {
      try {
        // Required lazily: posthog-react-native is native and optional in tests.
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const { captureException } = require('../posthog') as typeof import('../posthog');
        // A non-Error cause (supabase-js, invokePayments and Stripe all throw
        // plain objects) gets a stable message so PostHog groups it per code
        // and operation instead of per diagnostic string.
        const original =
          error.cause instanceof Error
            ? error.cause
            : Object.assign(new Error(`${error.code} in ${error.workflow ?? 'app'}.${error.operation ?? 'unspecified'}`), {
                name: `AppError(${error.category})`,
              });
        captureException(original, {
          handled: true,
          error_code: error.code,
          error_category: error.category,
          error_severity: error.severity,
          error_priority: report.metadata.priority,
          error_outcome: error.outcome,
          workflow: error.workflow,
          operation: error.operation,
          screen: options.screen,
          correlation_id: error.correlationId,
        });
      } catch {
        // monitoring must never break the app
      }
    }

    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.warn('[error]', report.message, report.metadata);
    }
  } catch {
    // monitoring must never break the app
  }
}

export default { logClientError, logClientInfo, reportError };

/** Groups "Error fetching bounty 3f2a… (attempt 2)" with its siblings. */
export function normalizeLogMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Bridge for lib/utils/error-logger.ts. Its error/critical calls (several
 * hundred, previously console-only) become structured rows grouped by
 * message. They rank P2 unless logged as critical: a logged error was handled
 * somewhere, so it is evidence, not an incident on its own. Never throws.
 */
export function reportLoggedError(
  level: 'error' | 'critical',
  message: string,
  context?: Record<string, unknown>
): void {
  try {
    if (process.env.NODE_ENV === 'test') return;
    const cause = context ? (context.error ?? context.err) : undefined;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { normalizeError } = require('../utils/app-error') as typeof import('../utils/app-error');
    const appError = normalizeError(cause ?? new Error(message), {
      operation: normalizeLogMessage(message),
      workflow: 'log',
      metadata: context,
    });
    if (appError.outcome === 'cancelled' || appError.severity === 'info') return;
    reportError(
      {
        ...appError,
        code: appError.code === 'unknown_error' ? 'logged_error' : appError.code,
        severity: level === 'critical' ? 'critical' : 'warning',
      },
      { recovery: 'none' }
    );
  } catch {
    // monitoring must never break the app
  }
}
