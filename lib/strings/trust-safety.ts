/**
 * Trust and safety notices. The four a helper sees while offering
 * (beforeAcceptance, applicationSent, pendingApplication, profile) are in plain
 * words and covered by the jargon test (offer-take-home.test.tsx); the keys
 * keep their old names so call sites don't churn.
 */
export const trustSafetyStrings = {
  beforeAcceptance: 'Don’t start work yet. Sending an offer doesn’t mean you’re chosen. Only begin after the poster chooses you on Bounty.',
  applicationSent: 'Offer sent—you haven’t been chosen yet. Wait until the poster chooses you on Bounty before starting work. Never accept payment outside the app.',
  pendingApplication: 'Your offer is waiting for the poster. You haven’t been chosen yet—don’t start work.',
  acceptedWork: 'You’ve been officially accepted on Bounty. Keep the agreement, updates, and any payment here. Never pay someone to receive this job.',
  paymentRequest: 'Never pay or accept payment outside Bounty. Bounty can’t protect payments made elsewhere.',
  contactRequest: 'Keep this job on Bounty. Don’t share contact details to move communication, agreements, or payment elsewhere.',
  incomingRequest: 'Asked to pay, get paid, or communicate outside Bounty? Don’t do it. Report this message.',
  paidCompletion: 'Complete this paid bounty through Bounty’s payment flow. Don’t settle it elsewhere.',
  posterHire: 'Hire through Bounty before work begins. Keep the agreement and payment here—an informal arrangement is not official acceptance.',
  general: 'Stay on Bounty to stay protected. Keep communication, agreements, and payments here.',
  paymentProtection: 'Bounty’s payment protections cover only payments made through Bounty. Never pay or take payment anywhere else.',
  posting: 'Keep this bounty on Bounty. Remove contact details or instructions to arrange payment elsewhere.',
  profile: 'Show your experience—not instructions to contact or pay you elsewhere. Keep job agreements on Bounty.',
  /** Pay-at-accept promise. Shown at post time and on the hire sheet; true only for at_accept bounties. */
  payWhenYouHire: 'You only pay when you hire. We hold the money until you approve the work.',
  escrowLimits:'Keep work and payment on Bounty. Refunds and releases depend on the bounty’s state and any dispute review.',
} as const;
