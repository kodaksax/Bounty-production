/**
 * Words for Bounty calls (poster <-> hired helper), in one place so the Call
 * button, the call sheet, the add-phone form and settings agree.
 * Pure: no React, no network. Reasons come from the server
 * (20261201120000_poster_hunter_calls.sql).
 *
 * Calls go phone to phone, so each person sees the other's real number.
 * Nothing here may promise that a number is hidden.
 */

/**
 * Reasons that mean "no calls between you on this job at all" (before the
 * hire, before the money is held, after the job closed, not the two people
 * on it). The Call button is not shown for these: there's nothing the
 * person can do about them.
 */
export const HIDDEN_CALL_REASONS: ReadonlySet<string> = new Set([
  'not_participants',
  'not_hired',
  'job_closed',
  'not_funded',
  'not_signed_in',
]);

export type CallRefusalAction = 'add_phone' | 'turn_on_calls' | 'message' | 'retry' | null;

export interface CallRefusalCopy {
  title: string;
  text: string;
  action: CallRefusalAction;
}

/** What calling shares, said the same way everywhere. */
export function numberSharingLine(otherFirst: string | null | undefined): string {
  const name = otherFirst || 'The other person';
  return `Calls use your own phone. ${name} will see your number, and you'll see theirs.`;
}

/** Why a call can't start right now, and the one thing that helps. */
export function describeCallRefusal(reason: string | null | undefined, otherFirst: string): CallRefusalCopy {
  const name = otherFirst || 'They';
  switch (reason) {
    case 'caller_no_phone':
      return {
        title: 'Verify your phone number to call',
        text: numberSharingLine(otherFirst),
        action: 'add_phone',
      };
    case 'caller_calls_off':
      return { title: 'Your calls are turned off', text: `Turn calls back on to call ${name}.`, action: 'turn_on_calls' };
    case 'recipient_no_phone':
      return {
        title: `${name} can't take calls yet`,
        text: `${name} hasn't set up calls on Bounty. Send a message instead.`,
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
    case 'not_funded':
      return {
        title: "Calls aren't available yet",
        text: "You can call each other once the job's payment is held by Bounty.",
        action: 'message',
      };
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

/** +12025550199 -> (202) 555-0199. Other countries are left as they are. */
export function formatUsPhone(e164: string | null | undefined): string {
  const d = (e164 ?? '').replace(/\D/g, '');
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  if (ten.length !== 10) return e164 ?? '';
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}
