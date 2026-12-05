/**
 * Words for Bounty calls (poster <-> hired helper), in one place so the Call
 * button, the call sheet, the add-phone sheet and the chat cards agree.
 * Pure: no React, no network. Reasons and statuses come from the server
 * (20261201120000_poster_hunter_calls.sql, supabase/functions/calls).
 */

export type CallStatus =
  | 'dialing'
  | 'ringing'
  | 'connected'
  | 'completed'
  | 'missed'
  | 'declined'
  | 'canceled'
  | 'failed';

export const LIVE_CALL_STATUSES: ReadonlySet<CallStatus> = new Set(['dialing', 'ringing', 'connected']);

export function isLiveCallStatus(status: string | null | undefined): boolean {
  return !!status && LIVE_CALL_STATUSES.has(status as CallStatus);
}

/**
 * Reasons that mean "no calls between you on this job at all" (before the
 * hire, after it closed, not the two people on it). The Call button is not
 * shown for these: there's nothing the person can do about them.
 */
export const HIDDEN_CALL_REASONS: ReadonlySet<string> = new Set([
  'not_participants',
  'not_hired',
  'job_closed',
  'not_signed_in',
]);

export type CallRefusalAction = 'add_phone' | 'turn_on_calls' | 'message' | 'retry' | null;

export interface CallRefusalCopy {
  title: string;
  text: string;
  action: CallRefusalAction;
}

/** Why a call can't start right now, and the one thing that helps. */
export function describeCallRefusal(reason: string | null | undefined, otherFirst: string): CallRefusalCopy {
  const name = otherFirst || 'They';
  switch (reason) {
    case 'caller_no_phone':
      return {
        title: 'Add your phone number to call',
        text: `Calls go through a Bounty phone number. ${name} won't see your number, and you won't see theirs.`,
        action: 'add_phone',
      };
    case 'caller_calls_off':
      return { title: 'Your calls are turned off', text: `Turn calls back on to call ${name}.`, action: 'turn_on_calls' };
    case 'recipient_no_phone':
      return {
        title: `${name} can't take calls yet`,
        text: `${name} hasn't set up Bounty calls. Send a message instead.`,
        action: 'message',
      };
    case 'quiet_hours':
      return {
        title: `${name} has quiet hours now`,
        text: "Send a message, and they'll see it when they're back.",
        action: 'message',
      };
    case 'dispute_open':
      return {
        title: 'Calls are paused during a report',
        text: "While Bounty looks into this job, please use messages so there's a written record.",
        action: 'message',
      };
    case 'unavailable':
      return { title: `You can't call ${name} right now`, text: 'Send a message instead.', action: 'message' };
    case 'account_inactive':
      return {
        title: "Calls aren't available on your account",
        text: 'Contact Bounty support if you think this is a mistake.',
        action: null,
      };
    case 'busy':
      return { title: `${name} is on another call`, text: 'Try again in a few minutes, or send a message.', action: 'message' };
    case 'they_are_calling_you':
      return {
        title: `${name} is calling you right now`,
        text: 'Your phone should ring in a moment. Answer it to talk.',
        action: null,
      };
    case 'you_are_on_a_call':
      return { title: "You're already on a Bounty call", text: 'Finish that call first.', action: null };
    case 'too_soon':
      return {
        title: `${name} didn't pick up a moment ago`,
        text: 'Give them a few minutes, or send a message.',
        action: 'message',
      };
    case 'rate_limited':
      return {
        title: 'Too many calls for now',
        text: 'Please wait a while before calling again, or send a message.',
        action: 'message',
      };
    case 'calls_paused':
      return { title: "Calls aren't available right now", text: 'Please send a message instead.', action: 'message' };
    case 'not_participants':
    case 'not_hired':
    case 'job_closed':
    case 'not_signed_in':
      return {
        title: "Calls aren't available for this job",
        text: 'You can call each other while the job is going on.',
        action: 'message',
      };
    default:
      return { title: "Couldn't start the call", text: 'Check your connection and try again.', action: 'retry' };
  }
}

/** "45 sec", "4 min", "1 hr 5 min". */
export function formatCallDuration(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} sec`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/** A running call timer: "02:13", "1:02:13". */
export function formatCallClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
}

/** +12025550199 -> (202) 555-0199, for "Didn't open? Call ... from this phone." */
export function formatUsPhone(e164: string | null | undefined): string {
  const d = (e164 ?? '').replace(/\D/g, '');
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  if (ten.length !== 10) return e164 ?? '';
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

export type CallTone = 'neutral' | 'good' | 'warn' | 'error';

export interface CallStatusCopy {
  title: string;
  text: string | null;
  tone: CallTone;
}

/** The caller's call sheet, for each server status (plus 'starting', before there is one). */
export function describeCallStatus(
  status: CallStatus | 'starting',
  otherFirst: string,
  details: { endedReason?: string | null; durationSeconds?: number | null } = {}
): CallStatusCopy {
  const name = otherFirst || 'them';
  const Name = otherFirst || 'They';
  switch (status) {
    case 'starting':
      return { title: 'Getting your call ready', text: null, tone: 'neutral' };
    case 'dialing':
      return {
        title: 'Your phone is calling Bounty',
        text: `When it connects, we'll ring ${name}. They'll see Bounty's number, not yours.`,
        tone: 'neutral',
      };
    case 'ringing':
      return {
        title: `Ringing ${name}`,
        text: `${Name} will hear who's calling and press 1 to talk.`,
        tone: 'neutral',
      };
    case 'connected':
      return {
        title: `On the phone with ${name}`,
        text: "Use your phone's call screen to mute, use the speaker or hang up.",
        tone: 'good',
      };
    case 'completed':
      return { title: 'Call ended', text: `You talked for ${formatCallDuration(details.durationSeconds)}.`, tone: 'neutral' };
    case 'missed':
      return { title: `${Name} didn't answer`, text: 'Send a message, or try again in a few minutes.', tone: 'warn' };
    case 'declined':
      return { title: `${Name} can't talk right now`, text: 'Send a message instead.', tone: 'warn' };
    case 'canceled':
      return { title: 'Call cancelled', text: null, tone: 'neutral' };
    case 'failed':
    default:
      if (details.endedReason === 'not_dialed') {
        return { title: "The call didn't start", text: "Your phone didn't call Bounty. Tap Call to try again.", tone: 'warn' };
      }
      if (details.endedReason === 'permission_revoked') {
        return { title: "This call can't go through", text: "Calls aren't available for this job right now.", tone: 'error' };
      }
      if (details.endedReason === 'recipient_busy') {
        return { title: `${Name} is on another call`, text: 'Try again in a few minutes, or send a message.', tone: 'warn' };
      }
      return { title: "The call didn't go through", text: 'Please try again in a few minutes.', tone: 'error' };
  }
}

/** A finished call as the chat shows it, from the viewer's side. */
export interface CallCardCopy {
  text: string;
  missed: boolean;
}

export interface CallCardInput {
  status: string;
  callerId: string | null;
  ringingAt: string | null;
  durationSeconds: number | null;
}

/**
 * Null for calls that never reached the other person's phone (tapped and
 * abandoned, superseded, refused) and for live calls: those would only be
 * noise in the chat.
 */
export function describeCallCard(call: CallCardInput, viewerId: string | null, otherFirst: string): CallCardCopy | null {
  const name = otherFirst || 'them';
  const Name = otherFirst || 'They';
  const iCalled = !!viewerId && call.callerId === viewerId;
  if (call.status === 'completed') {
    const len = formatCallDuration(call.durationSeconds);
    return { text: iCalled ? `You called ${name} · ${len}` : `${Name} called you · ${len}`, missed: false };
  }
  const rang = !!call.ringingAt;
  if (!rang) return null;
  if (call.status === 'missed' || call.status === 'declined' || call.status === 'canceled') {
    return iCalled
      ? { text: `You called ${name} · No answer`, missed: false }
      : { text: `Missed call from ${name}`, missed: true };
  }
  return null;
}

/** The add-phone sheet's error line for each server reason. */
export function describePhoneVerifyError(reason: string | null | undefined): string {
  switch (reason) {
    case 'invalid_phone':
      return "That doesn't look like a US phone number. Check it and try again.";
    case 'too_many_attempts':
      return 'Too many tries. Please wait 10 minutes and try again.';
    case 'code_expired':
      return 'That code has expired. Tap "Send a new code".';
    case 'wrong_code':
      return "That code isn't right. Check the text message and try again.";
    case 'blocked':
      return "We can't send a code to this number. Try a different number.";
    case 'no_callable_job':
      return "You can add a number once you're working on a job with someone.";
    case 'calls_paused':
      return "Calls aren't available right now.";
    default:
      return 'Something went wrong. Please try again.';
  }
}
