/**
 * What to do when sending an offer (bountyRequestService.create) fails.
 *
 * create() resolves `{ success: false, error }` for a server refusal and for a
 * dropped connection alike, so a screen that treats every failure the same way
 * either tells a hunter whose offer was refused that it "may have gone
 * through", or tells one whose connection dropped that it was refused.
 *
 *  - closed       The bounty stopped taking offers, or this hunter's earlier
 *                 offer on it was already turned down. Say so and reload, so
 *                 the screen stops offering an action that cannot work.
 *  - id_required  The poster requires ID verification (the bounty_requests
 *                 BEFORE INSERT trigger, 20260915053615). Offer verification.
 *  - message      The offer message broke a rule (too long, or contact
 *                 details before hiring; #1078). Keep the sheet open with the
 *                 text and say what to change.
 *  - unconfirmed  The connection dropped; the offer may or may not have been
 *                 saved. Sending again is safe: bounty_requests is unique per
 *                 (bounty_id, hunter_id) and a repeat resolves to the pending
 *                 row instead of a second offer.
 *  - refused      The "Hunters can create applications" insert policy said no
 *                 (42501). Postgres doesn't say which clause, so the copy
 *                 says the offer wasn't sent and what to try, not "Access
 *                 Denied".
 *  - rejected     Anything else the server refused, with the mapped copy.
 */
import { isRlsViolation } from './account-status-errors';
import { isTransportFailure } from './app-error';
import { APPLICATION_MESSAGE_INVALID_CODE } from './application-message-rules';
import { getUserFriendlyError } from './error-messages';

export type ApplyFailureKind = 'closed' | 'id_required' | 'message' | 'unconfirmed' | 'refused' | 'rejected';

export interface ApplyFailure {
  kind: ApplyFailureKind;
  title: string;
  message: string;
  /** Sending again could work: keep the sheet open with what they wrote. */
  retryable: boolean;
}

/** Set by bountyRequestService.create when an earlier offer is no longer pending or accepted. */
export const APPLICATION_CLOSED_CODE = 'application_closed';

export const APPLY_UNCONFIRMED_COPY = {
  title: 'Offer not confirmed',
  message:
    "We lost the connection, so we can't tell whether your offer was sent. Check your connection and send it again. It won't be sent twice.",
} as const;

const ID_REQUIRED_COPY = {
  title: 'ID verification required',
  message: 'This poster only takes offers from helpers who have verified their ID.',
} as const;

export const APPLY_REFUSED_COPY = {
  title: "Your offer wasn't sent",
  message:
    "This job couldn't take your offer. Try again later, or pick another job.",
} as const;

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

/**
 * @param error The `error` string from create()'s failure result, or whatever
 *   a caller caught.
 * @param code The failure result's `code`, when it has one.
 */
export function classifyApplyFailure(error: unknown, code?: string | null): ApplyFailure {
  const input = typeof error === 'string' ? new Error(error) : error;
  const text = messageOf(input);
  if (isTransportFailure(input)) {
    return { kind: 'unconfirmed', ...APPLY_UNCONFIRMED_COPY, retryable: true };
  }
  if (code === APPLICATION_MESSAGE_INVALID_CODE) {
    return { kind: 'message', title: 'Edit your message', message: text, retryable: true };
  }
  if (code === APPLICATION_CLOSED_CODE) {
    return { kind: 'closed', title: 'Offer already sent', message: text, retryable: false };
  }
  if (/requires id verification/i.test(text)) {
    return { kind: 'id_required', ...ID_REQUIRED_COPY, retryable: false };
  }
  if (isRlsViolation({ code, message: text })) {
    return { kind: 'refused', ...APPLY_REFUSED_COPY, retryable: false };
  }
  // getUserFriendlyError keeps user-actionable copy ("no longer accepting
  // applications") and replaces anything technical, so a PostgREST string is
  // never shown.
  const friendly = getUserFriendlyError(input ?? new Error('Failed to apply.'));
  if (friendly.type === 'state_conflict') {
    return { kind: 'closed', title: friendly.title, message: friendly.message, retryable: false };
  }
  return { kind: 'rejected', title: friendly.title, message: friendly.message, retryable: friendly.retryable };
}
