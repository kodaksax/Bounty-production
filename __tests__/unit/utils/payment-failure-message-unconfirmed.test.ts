/**
 * Payment copy never claims a result nobody verified (PAY-01).
 *  - payment_intent_unexpected_state / payment_outcome_unknown: "we couldn't
 *    confirm", check the wallet; never "didn't go through".
 *  - A dropped connection: no "Nothing was charged".
 *  - Only codes that are Stripe's (or the device's) own refusal keep it.
 */
import { describePaymentFailure } from '../../../lib/utils/payment-failure-message';
import { failureEventProps } from '../../../lib/utils/stripe-error';

describe('describePaymentFailure: unverified outcomes', () => {
  test.each(['payment_intent_unexpected_state', 'payment_outcome_unknown'])(
    '%s asks the payer to check, and does not say it failed',
    (code) => {
      const copy = describePaymentFailure(
        failureEventProps({ type: 'invalid_request_error', code, message: 'x' }, { flow: 'wallet_deposit', paymentMethodType: 'card' }),
        { walletName: 'Apple Pay' }
      );
      expect(copy).toEqual({
        title: "We couldn't confirm this payment yet.",
        message: 'Check your wallet before trying again.',
        action: 'check_status',
      });
      expect(`${copy.title} ${copy.message}`).not.toMatch(/didn't go through|Nothing was charged/i);
    }
  );

  test('a dropped connection does not claim nothing was charged', () => {
    const copy = describePaymentFailure(
      failureEventProps({ type: 'api_connection_error', message: 'offline' }, { flow: 'wallet_deposit' })
    );
    expect(copy.message).not.toMatch(/Nothing was charged/i);
    expect(copy.action).toBe('retry');
  });

  test("a bank's processing_error decline still says nothing was charged", () => {
    const copy = describePaymentFailure(
      failureEventProps({ type: 'card_error', code: 'processing_error', message: 'x' }, { flow: 'wallet_deposit' })
    );
    expect(copy.message).toContain('Nothing was charged');
  });

  test('no SDK on the device: refused before Stripe, so nothing was charged', () => {
    const copy = describePaymentFailure(
      failureEventProps({ type: 'api_error', code: 'sdk_unavailable', message: 'x' }, { flow: 'wallet_deposit' })
    );
    expect(copy.title).toBe("Card payments aren't available here right now.");
    expect(copy.message).toContain('Nothing was charged');
  });
});
