/**
 * Copy for the "Using Venmo or Cash App?" help sheet
 * (components/payout-destination-help.tsx), opened from the onboarding payout
 * step and from Payout Methods.
 *
 * Why it exists: bank details are entered on Stripe's hosted pages, and the
 * bank list there has no Venmo or Cash App, because neither is a bank. Both
 * issue a routing and account number, which can be typed in by hand.
 *
 * Updating the steps:
 *   - Venmo and Cash App move their menus. Check the path in the current app,
 *     or on help.venmo.com ("Direct Deposit FAQ") and cash.app/help ("Direct
 *     Deposit Account & Routing Numbers"), then edit `steps` below. Nothing
 *     else needs to change.
 *   - Never quote Stripe's button labels. Stripe owns that screen and rewords
 *     it, so describe what to look for instead.
 *   - Every app's steps must end with manualEntryStep(): finding the numbers
 *     is no use to someone still searching Stripe's list for "Venmo".
 *   - Don't promise that a payout will succeed. Some apps turn these away.
 *   - This is only about where Stripe sends pay earned on Bounty. Never word it
 *     as a way for people to pay each other: that is off-platform payment.
 */

export type PayoutDestination = 'venmo' | 'cash_app' | 'bank';

export type PayoutDestinationGuide = {
  /** Chip label. */
  label: string;
  steps: readonly string[];
  /** Who the steps work for, or what to do when they don't. */
  note?: string;
};

const manualEntryStep = (appName: string) =>
  `In Stripe's bank list, don't search for ${appName}. Look for the option to enter your account details manually, then type in both numbers.`;

export const DEFAULT_PAYOUT_DESTINATION: PayoutDestination = 'venmo';

/** Chip order. */
export const PAYOUT_DESTINATIONS: readonly PayoutDestination[] = ['venmo', 'cash_app', 'bank'];

export const PAYOUT_DESTINATION_GUIDES: Record<PayoutDestination, PayoutDestinationGuide> = {
  venmo: {
    label: 'Venmo',
    steps: [
      'Open Venmo and go to the Me tab.',
      'Tap the gear icon, then Direct Deposit.',
      'Tap View Account Number and copy your routing and account numbers. Venmo may ask you to verify your identity first.',
      manualEntryStep('Venmo'),
    ],
    note: "Only eligible Venmo accounts get these numbers. If you don't see them, use a bank account instead.",
  },
  cash_app: {
    label: 'Cash App',
    steps: [
      'Open Cash App and go to the Money tab.',
      'Tap your cash balance to see your account and routing numbers, then copy both.',
      manualEntryStep('Cash App'),
    ],
    note: "The numbers are available once you've ordered and activated a Cash App Card.",
  },
  bank: {
    label: 'Bank',
    steps: [
      "Search for your bank in Stripe's list and follow the steps to connect it.",
      "If your bank isn't listed, look for the option to enter your account details manually, then type in your routing and account numbers.",
    ],
  },
};

export const PAYOUT_DESTINATION_HELP_COPY = {
  link: 'Using Venmo or Cash App?',
  linkHint: 'Shows how to find the account details Stripe asks for',
  title: 'Using Venmo or Cash App?',
  body: "They aren't banks, so you won't find them in Stripe's bank list. You can enter their routing and account numbers instead.",
  footer:
    'Not every app accepts payouts this way. You can always switch to a regular bank account in Payout Methods.',
  done: 'Got it',
} as const;
