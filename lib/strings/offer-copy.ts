/**
 * Words for a helper offering to do a job: the feed card's button, the job
 * detail's offer button and the alerts around sending an offer
 * (components/bounty-list-item.tsx, components/bountydetailmodal.tsx,
 * components/application-pitch-modal.tsx).
 *
 * Plain-language standard: "job", "helper", "offer". Never "apply",
 * "application", "bounty" as a noun or "hunter" (__tests__/helpers/jargon.ts).
 */
export const OFFER_COPY = {
  /** Feed card button (was "View & Apply"). */
  seeJob: 'See job',
  seeJobLabel: (title: string) => `See job: ${title}`,
  /** Under the poster's name on the feed card (was "posted a bounty"). */
  postedAJob: 'posted a job',
  /** Job detail's button (was "Apply for Bounty" / "Application Submitted"). */
  offer: 'Offer to do this job',
  /** The button while the offer is on its way. */
  sending: 'Sending offer…',
  /**
   * trustSafetyStrings.beforeAcceptance in one line: pinned under the job's
   * button and shown under "Send offer". The full notice is in the far-away
   * dialog, and the sent offer repeats it.
   */
  dontStartYet: 'Don’t start work until you’re chosen.',
  offerSent: 'Offer sent',
  chosen: 'You’re chosen',
  /** Job detail for the poster, or a helper already chosen: the button goes to their page for the job. */
  goToYourJob: 'Go to your job',

  /** The offer step inside the job detail. */
  stepTitle: 'Send your offer',
  closeStep: 'Back to the job',
  noteLabel: (posterName: string | null) => `Note to ${posterName ?? 'the poster'}`,
  noteOptional: '(optional)',
  /** $150+ jobs (lib/utils/pitch-requirement.ts). */
  noteRequired: '(required)',
  notePlaceholder: 'Your experience, or when you’re free',

  /** The offer step's button, and the far-away dialog's. */
  confirmSend: 'Send offer',
  cancel: 'Cancel',
  /** Confirm dialog when the job is in person and far away (lib/utils/far-offer.ts). */
  farConfirmTitle: 'This job is in person',
  farConfirmBody: (miles: number) =>
    `It's about ${miles.toLocaleString('en-US')} miles from you, and the poster needs someone who can be there. Send your offer only if you can get there.`,

  ok: 'OK',

  verifyEmailTitle: 'Check your email first',
  verifyEmailBody: "Please confirm your email before you offer to do a job. We've sent a link to your inbox.",
  notNow: 'Not now',
  resendEmail: 'Resend email',
  resendSentTitle: 'Email sent',
  resendSentBody: (email: string) => `Check ${email} (and your spam folder) for the link.`,
  resendFailTitle: "Couldn't send email",
  resendFailBody: 'Please try again in a minute.',
  resendOfflineBody: 'Check your connection and try again.',
  genericFailTitle: "Couldn't send your offer",
  genericFailBody: 'Please try again.',
  ownJobTitle: 'This is your job',
  ownJobBody: "You can't offer to do your own job.",
  takenTitle: 'Someone is already doing this job',
  takenBody: 'The poster already chose a helper.',

  networkTitle: 'Connection problem',
  networkBody: "Your offer may have gone through. Tap Check and we'll look.",
  check: 'Check',
  retry: 'Try again',
  foundTitle: 'Your offer was sent',
  notFoundTitle: "We couldn't find your offer",
  notFoundBody: "It didn't go through. Do you want to try again?",
  checkFailTitle: "We couldn't check your offer",
  checkFailBody: 'Please try again.',

  /** Offer sheet (H.2) pitch field. */
  pitchEncouraged: 'Offers with a note get chosen more often.',
  pitchTooShort: (min: number) => `Write at least ${min} characters to send this offer.`,
  /** Under the offer step's note when the job needs one ($150+): before they type. */
  pitchRequiredRule: (min: number) =>
    `This job needs a note of at least ${min} characters. No phone numbers, emails or links until you're chosen.`,
  pitchLabel: 'Your note to the poster',
  pitchPlaceholder: 'Share your experience with the poster…',
  /** Under the offer-message prompt (#1078): the limit and the contact rule, before they type. */
  messageRules: (max: number) =>
    `Up to ${max.toLocaleString('en-US')} characters. No phone numbers, emails or links until you're chosen.`,
} as const;
