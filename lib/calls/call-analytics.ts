/**
 * How calls are used, for PostHog: who sees the Call button, when in a job
 * they tap it, what stops them, and what they do next.
 * Events and questions: docs/analytics/CALLS_USAGE.md.
 *
 * Ids, enums and numbers only: never a phone number, a name or a code.
 * Calls go phone to phone, so nothing here knows whether a call was answered
 * or how long it lasted. `call_dialer_opened` is the last thing Bounty sees.
 */
import { capture } from 'lib/posthog';
import type { CallEntryPoint } from '../services/call-service';

/** Where in the job a call happens. Sent with every event it is known for. */
export interface CallJobContext {
  bountyId: string;
  callerRole: 'poster' | 'hunter' | null;
  jobStatus: string | null;
  hiredAt: string | null;
}

export type CallSheetAction = 'message' | 'report' | 'verify_phone' | 'turn_on_calls' | 'retry' | 'redial';
export type PhoneVerificationStep = 'code_requested' | 'code_request_failed' | 'code_rejected' | 'verified';
export type PhoneVerificationSource = 'call_sheet' | 'settings';

/** Whole hours since the hire, or null when the hire time isn't known. */
export function hoursSinceHire(hiredAt: string | null | undefined, now: number = Date.now()): number | null {
  const at = hiredAt ? Date.parse(hiredAt) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 3_600_000)) : null;
}

function jobProps(job: CallJobContext) {
  return {
    bounty_id: job.bountyId,
    caller_role: job.callerRole,
    job_status: job.jobStatus,
    hours_since_hire: hoursSinceHire(job.hiredAt),
    // The caller's own clock: PostHog's timestamp can't say if it was evening for them.
    local_hour: new Date().getHours(),
  };
}

// One "shown" per job and place per app run, so re-renders and return visits
// don't inflate the number the taps are compared with.
const shown = new Set<string>();

export function trackCallButtonShown(job: CallJobContext, entryPoint: CallEntryPoint, reason: string | null): void {
  const key = `${job.bountyId}:${entryPoint}`;
  if (shown.has(key)) return;
  shown.add(key);
  capture('call_button_shown', { ...jobProps(job), call_entry_point: entryPoint, call_availability: reason ?? 'ready' });
}

export function trackCallButtonTapped(job: CallJobContext, entryPoint: CallEntryPoint, reason: string | null): void {
  capture('call_button_tapped', { ...jobProps(job), call_entry_point: entryPoint, call_availability: reason ?? 'ready' });
}

/** The phone's dialer was asked to open. `opened` false = this device can't place calls. */
export function trackCallDialer(job: CallJobContext, entryPoint: CallEntryPoint, opened: boolean): void {
  capture(opened ? 'call_dialer_opened' : 'call_dialer_unavailable', { ...jobProps(job), call_entry_point: entryPoint });
}

/** What someone did in the call sheet; `refusedReason` when it was showing a refusal. */
export function trackCallSheetAction(job: CallJobContext, action: CallSheetAction, refusedReason: string | null): void {
  capture('call_sheet_action', { ...jobProps(job), call_action: action, call_refused_reason: refusedReason });
}

export function trackPhoneVerification(source: PhoneVerificationSource, step: PhoneVerificationStep, errorCode?: string): void {
  // Only our own short codes. Other failures carry the provider's sentence, which could quote the number.
  const code = errorCode && /^[a-z_]{1,40}$/.test(errorCode) ? errorCode : errorCode ? 'other' : null;
  capture('call_phone_verification', { verification_source: source, verification_step: step, verification_error: code });
}

export function trackCallsSetting(enabled: boolean, source: PhoneVerificationSource): void {
  capture('calls_setting_changed', { calls_enabled: enabled, setting_source: source });
}
