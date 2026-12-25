import type { BountyFundingState } from '../services/bounty-funding-service';

export interface FundingCopy {
  icon: 'lock' | 'schedule' | 'money-off';
  title: string;
  /** One line that stands on its own, for the detail sheet where `body` is a tap away. */
  short: string;
  body: string;
}

/** Hunter-facing copy per funding state. null = render nothing. */
export const FUNDING_COPY: Record<BountyFundingState, FundingCopy | null> = {
  held: {
    icon: 'lock',
    title: 'Payment held',
    short: 'Payment held by Bounty',
    body: "Bounty is holding this reward. It's released to the hunter when the poster approves the work.",
  },
  held_on_selection: {
    icon: 'schedule',
    title: 'Payment not held yet',
    short: 'Payment held once you’re chosen',
    body: 'Bounty takes the payment from the poster when they choose a hunter, before any work starts.',
  },
  not_held: {
    icon: 'money-off',
    title: 'No payment held',
    short: 'No payment held',
    body: "Bounty isn't holding payment for this bounty.",
  },
  not_applicable: null,
};
