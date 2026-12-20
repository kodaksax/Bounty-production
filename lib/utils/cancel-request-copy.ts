/**
 * Words for "I can't do this job any more" (app/bounty/[id]/cancel.tsx, #1202).
 *
 * Only the hired helper can send this request (request_bounty_cancellation),
 * so every word is theirs. The screen used to offer them the poster's reasons
 * ("Posted by mistake", "Changed my mind").
 */
import type { CancellationReasonCategory } from '../services/cancellation-service';

export type CancelReasonKey = Extract<
  CancellationReasonCategory,
  'something_came_up' | 'cant_reach_poster' | 'not_as_described' | 'safety_concern' | 'other'
>;

export interface CancelReason {
  key: CancelReasonKey;
  label: string;
  /** What the poster reads when the helper adds nothing. Null: they have to say. */
  sends: string | null;
}

/** `poster` is the poster's first name, or "the poster". */
export function cancelReasons(poster: string): CancelReason[] {
  return [
    { key: 'something_came_up', label: 'Something came up', sends: "Something came up and I can't do it." },
    { key: 'cant_reach_poster', label: `I can't reach ${poster}`, sends: "I haven't been able to reach you." },
    { key: 'not_as_described', label: "It's not what was described", sends: "The bounty isn't what was described." },
    // The poster reads what is sent, so this one says nothing about safety.
    { key: 'safety_concern', label: "I don't feel safe", sends: "I can't finish this bounty." },
    { key: 'other', label: 'Something else', sends: null },
  ];
}

/**
 * What goes to the poster: the reason in a sentence, then anything the helper
 * added. Null while there is nothing to send yet.
 */
export function cancelReasonToSend(reason: CancelReason | null, note: string): string | null {
  const added = note.trim();
  if (!reason) return null;
  if (!reason.sends) return added || null;
  return added ? `${reason.sends} ${added}` : reason.sends;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function cancelRequestCopy({
  poster,
  amount,
  isForHonor,
}: {
  poster: string;
  /** "$45"; unused for an honor job. */
  amount: string;
  isForHonor: boolean;
}) {
  const Poster = capital(poster);
  return {
    title: "Can't do this bounty?",
    whatHappens: isForHonor
      ? `This ends the bounty right away. ${Poster} is told and can post it again. No money was held.`
      : `${Poster} has to agree. If they do, the bounty ends, the full ${amount} goes back to them, and you aren't paid. They can also say no, or report a problem.`,
    why: 'What happened?',
    note: `Anything ${poster} should know?`,
    noteHint: `${Poster} will read this.`,
    safetyTitle: 'If you are in danger, leave and call 911',
    safetyText: `${Poster} reads what you send here, so we only tell them you can't finish. Tell Bounty the rest in private.`,
    safetyButton: 'Tell Bounty privately',
    send: isForHonor ? 'End the bounty' : `Ask ${poster} to cancel`,
    sending: isForHonor ? 'Ending the bounty' : 'Sending your request',
    keep: 'Keep the bounty',
    sentTitle: `Sent to ${poster}`,
    waitingTitle: `Waiting for ${poster}`,
    waitingText: `You're still on the bounty until ${poster} answers. We'll tell you when they do. A quick message helps.`,
    endedTitle: "You're off this bounty",
    endedText: `${Poster} has been told. No money was held, so there is nothing to pay back.`,
    message: `Message ${poster}`,
    failedTitle: "That didn't send",
    failedText: 'Nothing changed, and you are still on the bounty. Please try again.',
    unknownTitle: "We couldn't check that it was sent",
    unknownText: 'Check your connection, then open the bounty again to see before you send it twice.',
  };
}
