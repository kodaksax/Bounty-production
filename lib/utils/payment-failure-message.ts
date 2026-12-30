/**
 * Plain-words explanation of a failed payment, for the payer.
 *
 * Reads the same FailureEventProps that payment_failed carries, so what the
 * poster is told and what analytics records can never disagree. Every
 * message says what happened and what to do next.
 *
 * decline_code `fraudulent` says the card can't be used on Bounty, and the
 * card is blocked for the session (lib/services/payment-method-block.ts):
 * payers kept retrying a card that could only be declined again. The copy
 * still names no fraud signal. Other fraud-flavoured codes (stolen_card,
 * lost_card, ...) are shown as an ordinary bank decline, per Stripe's
 * guidance that telling a fraudster which signal tripped helps them.
 */

import type { FailureEventProps } from './stripe-error';

export type PaymentFailureAction =
  /** Another card or wallet is the way forward. */
  | 'another_method'
  /** Transient; the same method may well work in a moment. */
  | 'retry'
  /** The charge may have gone through; check the wallet before paying again. */
  | 'check_status';

export interface PaymentFailureMessage {
  title: string;
  message: string;
  action: PaymentFailureAction;
}

export interface PaymentFailureMessageOptions {
  /** The wallet this device can pay with, if any. Offered as the alternative. */
  walletName?: 'Apple Pay' | 'Google Pay' | null;
}

const BLOCKED = new Set(['fraudulent']);
const INSUFFICIENT = new Set(['insufficient_funds']);
const ZIP = new Set(['incorrect_zip']);
const CVC = new Set(['incorrect_cvc', 'invalid_cvc']);
const EXPIRED = new Set(['expired_card']);
const NUMBER = new Set(['incorrect_number', 'invalid_number']);
const AUTH = new Set([
  'authentication_required',
  'authentication_failed',
  'payment_intent_authentication_failure',
]);
const SESSION_AUTH = new Set(['authentication_required']);
const LIMIT = new Set(['card_velocity_exceeded', 'withdrawal_count_limit_exceeded']);
const TRANSIENT = new Set(['processing_error', 'try_again_later', 'rate_limit']);
const TRANSIENT_TYPES = new Set(['api_connection_error', 'rate_limit_error']);
/** Connection failures: Stripe's answer never arrived, so nothing is known. */
const CONNECTION_TYPES = new Set(['api_connection_error']);
/**
 * Not a failure: the result is unknown. payment_intent_unexpected_state is
 * what confirming an intent that already succeeded returns.
 */
const UNCONFIRMED = new Set(['payment_intent_unexpected_state', 'payment_outcome_unknown']);
const NO_SDK = new Set(['sdk_unavailable']);
/** Refused on the device: Apple Pay has no card in Wallet, or isn't set up for this app. */
const APPLE_PAY_UNAVAILABLE = new Set(['apple_pay_unavailable']);

export function describePaymentFailure(
  failure: FailureEventProps | null | undefined,
  options: PaymentFailureMessageOptions = {}
): PaymentFailureMessage {
  const codes = [failure?.decline_code, failure?.code, failure?.error_code].filter(
    (c): c is string => typeof c === 'string' && c.length > 0
  );
  const has = (set: Set<string>) => codes.some(c => set.has(c));
  const type = failure?.type ?? failure?.error_type;

  // Don't suggest the wallet that just failed.
  const wallet =
    options.walletName &&
    !(
      (options.walletName === 'Apple Pay' && failure?.payment_method_type === 'apple_pay') ||
      (options.walletName === 'Google Pay' && failure?.payment_method_type === 'google_pay')
    )
      ? options.walletName
      : null;
  const tryAnother = wallet ? `Try another card or ${wallet}.` : 'Try another card.';
  const paidWithApplePay = failure?.payment_method_type === 'apple_pay';

  // Together these read "This card can't be used on Bounty. Try a different
  // card." No wallet suggestion: the copy is fixed.
  if (failure?.retry_blocked || has(BLOCKED)) {
    return {
      title: "This card can't be used on Bounty.",
      message: 'Try a different card.',
      action: 'another_method',
    };
  }
  if (has(INSUFFICIENT)) {
    return {
      title: "This card doesn't have enough funds.",
      message: `Your bank declined it for this amount. ${tryAnother}`,
      action: 'another_method',
    };
  }
  if (has(ZIP)) {
    return {
      title: "Your bank couldn't match the billing ZIP code.",
      message: paidWithApplePay
        ? `Check the billing address on this card in Apple Wallet, or try another card.`
        : `Check the ZIP code saved with this card. ${tryAnother}`,
      action: 'another_method',
    };
  }
  if (has(CVC)) {
    return {
      title: "The card's security code didn't match.",
      message: `Check the security code on your card and add the card again. ${tryAnother}`,
      action: 'another_method',
    };
  }
  if (has(EXPIRED)) {
    return { title: 'This card has expired.', message: tryAnother, action: 'another_method' };
  }
  if (has(NUMBER)) {
    return {
      title: "Your bank didn't recognise this card number.",
      message: tryAnother,
      action: 'another_method',
    };
  }
  if (type === 'api_error' && has(SESSION_AUTH)) {
    return {
      title: 'Your session needs attention.',
      message: 'Please sign in again before trying this payment.',
      action: 'retry',
    };
  }
  if (has(AUTH)) {
    return {
      title: "Your bank's approval step wasn't completed.",
      message: `Nothing was charged. Try again and approve it when your bank asks, or use another card.`,
      action: 'retry',
    };
  }
  if (has(LIMIT)) {
    return {
      title: 'This card has reached a spending limit.',
      message: `Your bank has paused payments on it for now. ${tryAnother}`,
      action: 'another_method',
    };
  }
  if (has(UNCONFIRMED)) {
    return {
      title: "We couldn't confirm this payment yet.",
      message: 'Check your wallet before trying again.',
      action: 'check_status',
    };
  }
  if (has(APPLE_PAY_UNAVAILABLE)) {
    // Nothing was sent to Stripe. A card is the way forward; never suggest
    // Apple Pay again here.
    return {
      title: "Apple Pay isn't set up on this phone.",
      message: 'Nothing was charged. Pay with a card instead.',
      action: 'another_method',
    };
  }
  if (has(NO_SDK)) {
    // Refused on the device before anything was sent to Stripe.
    return {
      title: "Card payments aren't available here right now.",
      message: 'Nothing was charged. Please try again later.',
      action: 'retry',
    };
  }
  if (has(TRANSIENT) || (type && TRANSIENT_TYPES.has(type))) {
    return {
      title: "We couldn't reach your bank.",
      // A dropped connection says nothing about whether money moved.
      message:
        type && CONNECTION_TYPES.has(type) && !has(TRANSIENT)
          ? 'Check your connection, then try again.'
          : 'Nothing was charged. Wait a moment and try again.',
      action: 'retry',
    };
  }
  // Every other card error is a decline: generic_decline, do_not_honor,
  // fraudulent, lost/stolen, card_not_supported, ...
  if (type === 'card_error' || failure?.decline_code) {
    return {
      title: 'Your bank declined this card.',
      message: tryAnother,
      action: 'another_method',
    };
  }
  return {
    title: "This payment didn't go through.",
    message: `Try again in a moment, or use another card${wallet ? ` or ${wallet}` : ''}.`,
    action: 'retry',
  };
}
