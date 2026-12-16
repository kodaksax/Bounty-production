/**
 * Words the job chat shows to BOTH sides, poster and helper alike, in the
 * same form. Because one string serves both, it uses neutral words ("job",
 * "helper", "offer", "report"); changing one changes it for both sides, so
 * each is approved string by string (approved 2026-11-28, E2E-13).
 *
 * Side-specific chat words live with each side's job page copy:
 *   poster  lib/utils/poster-stage-copy.ts  (POSTER_THREAD_COPY, posterThreadCard)
 *   helper  lib/utils/hunter-stage-copy.ts  (HUNTER_THREAD_COPY, hunterThreadCard)
 * and lib/utils/thread-card-copy.ts picks between them.
 *
 * No imports, so both side modules can read it.
 */

/**
 * Why someone asked to cancel, as they wrote it. The stored text starts with
 * a tag for Bounty's own counting ("[category:changed_mind] My car broke
 * down"), which the other person was shown.
 */
export function cancellationReasonText(reason: string | null | undefined): string | null {
  return reason?.replace(/^\s*\[category:[a-z_]*\]\s*/i, '').trim() || null;
}

export const SHARED_THREAD_CARD = {
  postedLabel: 'Job posted',
  offerLabel: 'Offer',
  /** An offer that closed without a decision (expired, the job closed). */
  offerClosed: 'This offer closed',
  /** Matches the job page's "Step 3 of 5 · Hired"; sentences say "chose". */
  hiredLabel: 'Hired',
  /** Over a second (or later) "it's done" card. Matches the helper's button. */
  resubmittedLabel: 'Sent updated work',
  /** Released only once the server confirms it; before that, as the job page's "Paying Ana…". */
  releasedLabel: 'Released',
  payingLabel: 'Approved, paying',
  honorLabel: 'Finished',
  honorTitle: 'Finished, for honor',
  cancelLabel: 'Cancellation',
  cancelRespond: 'Answer the request',
  cancelViewRequest: 'See the request',
  /** No refund sentence: where the money goes is the job page's to say. */
  cancelApprovedTitle: 'The job was cancelled',
  cancelDeclinedTitle: 'The job carries on',
  cancelDeclinedSubtitle: 'The request to cancel was turned down',
  disputeLabel: 'Problem reported',
  disputeMine: 'You reported a problem',
  disputeTheirs: (name: string) => `${name} reported a problem`,
  disputeLive: 'Paused while Bounty looks into it',
  disputeClosed: 'Closed',
  disputeCta: 'See the report',
  update: 'Update',
} as const;

/** One-line centred notes in the timeline. */
export const SHARED_THREAD_NOTE = {
  cancelled: 'Job cancelled',
  disputeResolved: 'Problem resolved',
  offerClosed: 'Offer closed',
  update: 'Update',
} as const;

/** The small details under a card. */
export const SHARED_THREAD_DETAIL = {
  /** "Pays $45": a statement, not a label, so it can't be read as a button. */
  pays: (amount: string) => `Pays ${amount}`,
  forHonor: 'For honor',
  where: 'Where',
  when: 'When',
  online: 'Online',
  proof: 'Proof',
  noProof: 'None attached',
  attachments: (n: number) => `${n} attachment${n === 1 ? '' : 's'}`,
  contextA11y: (title: string, reward: string) => `Job: ${title}, ${reward}`,
  yourMove: 'Your move',
  done: 'Done',
  expandHint: 'Show full message',
  collapseHint: 'Collapse message',
} as const;

/** The thread screen itself, both sides. */
export const SHARED_THREAD_SCREEN = {
  notLoaded: "We couldn't load this job.",
  goBack: 'Go back',
  couldNotOpenChatTitle: "Couldn't open the chat",
  couldNotOpenChatBody: 'Please try again.',
  tryAgain: 'Try again',
  notNow: 'Not now',
  somethingWrong: 'Something went wrong',
} as const;
