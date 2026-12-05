/**
 * Reasons a participant can give when they report a problem on a bounty a
 * hunter is committed to. Each maps to bounty_disputes.reason_code, which
 * support filters the queue on (20261002120100_review_window_and_recourse_queue.sql).
 *
 * The poster's list is the fix for trust-spine T22: before it, a poster whose
 * hunter went quiet was sent from "Cancel" to a dispute screen that required a
 * cancellation request only the hunter can file.
 */
import type { DisputeReasonCode } from '../services/dispute-service';
import { REVIEW_WINDOW_ENABLED } from '../feature-flags';

export interface DisputeReasonOption {
  code: DisputeReasonCode;
  label: string;
  /** What we tell the reporter happens next, under the chip. */
  help: string;
}

export function getDisputeReasonOptions(
  role: 'poster' | 'hunter',
  opts: { workSubmitted: boolean }
): DisputeReasonOption[] {
  if (role === 'poster') {
    const options: DisputeReasonOption[] = [];
    // A hunter whose work is waiting on the poster has, by definition, responded.
    if (!opts.workSubmitted) {
      options.push({
        code: 'hunter_unresponsive',
        label: "Your helper hasn't replied",
        help: "We'll contact your helper. If they can't do the job, Bounty gives you back the money it holds for it.",
      });
    }
    if (opts.workSubmitted) {
      options.push({
        code: 'work_quality',
        label: "Work doesn't match the job",
        help: "We look at the work they sent and the job description, then decide who gets the money Bounty holds.",
      });
    }
    options.push(
      {
        code: 'missed_deadline',
        label: 'Missed the agreed time',
        help: 'We check what you agreed in your messages, then decide who gets the money Bounty holds.',
      },
      {
        code: 'scope_disagreement',
        label: 'We disagree about the job',
        help: 'We read your messages and the job description with both of you.',
      },
      { code: 'other', label: 'Something else', help: "Tell us what happened and we'll follow up." }
    );
    return options;
  }

  const options: DisputeReasonOption[] = [];
  // The 72-hour promise is only true once the review window is live
  // (REVIEW_WINDOW_ENABLED); until then the hunter gets the same honest
  // line as before submitting.
  if (opts.workSubmitted && REVIEW_WINDOW_ENABLED) {
    options.push({
      code: 'poster_unresponsive',
      label: "The poster hasn't replied",
      help: "Your work is already with the poster. If they don't reply within 72 hours of you sending it, we look at it anyway.",
    });
  } else {
    options.push({
      code: 'poster_unresponsive',
      label: "The poster hasn't replied",
      help: "We'll contact the poster. Bounty keeps holding the money while we look into it.",
    });
  }
  options.push(
    {
      code: 'scope_disagreement',
      label: 'The poster changed the job',
      help: 'We read your messages and the original job description.',
    },
    {
      code: 'communication',
      label: 'Communication broke down',
      help: "We'll step in between you and the poster.",
    },
    { code: 'other', label: 'Something else', help: "Tell us what happened and we'll follow up." }
  );
  return options;
}
