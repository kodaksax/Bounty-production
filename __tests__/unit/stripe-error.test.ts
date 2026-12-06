import {
  failureEventProps,
  failureFromLastPaymentError,
  PAYMENT_FLOWS,
  getPaymentIntentIdFromClientSecret,
  serializeStripeError,
} from '../../lib/utils/stripe-error';

describe('serializeStripeError', () => {
  test('preserves useful structured Stripe decline fields', () => {
    expect(
      serializeStripeError({
        type: 'StripeCardError',
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        message: 'Your card was declined.',
        requestId: 'req_123',
      })
    ).toEqual({
      type: 'StripeCardError',
      code: 'card_declined',
      decline_code: 'insufficient_funds',
      message: 'Your card was declined.',
      request_id: 'req_123',
    });
  });

  test('never coerces an object error to [object Object]', () => {
    const serialized = serializeStripeError({ raw: { type: 'StripeError' } });

    expect(serialized.message).not.toBe('[object Object]');
    expect(serialized).toMatchObject({ type: 'StripeError', message: 'Unknown Stripe error' });
  });

  test('preserves the useful string representation of Error instances', () => {
    expect(serializeStripeError(new Error('card declined')).message).toBe('card declined');
  });

  test('preserves both payment intent and charge identifiers', () => {
    expect(
      serializeStripeError({
        raw: { payment_intent: 'pi_123', charge: 'ch_123' },
      })
    ).toMatchObject({
      object_id: 'pi_123',
      payment_intent_id: 'pi_123',
      charge_id: 'ch_123',
    });
  });
});

describe('failureEventProps', () => {
  const W = { flow: 'wallet_deposit' } as const;

  test('always carries the flow it was given, thrown error or not', () => {
    for (const flow of PAYMENT_FLOWS) {
      expect(failureEventProps(new Error('x'), { flow }).flow).toBe(flow);
      expect(failureEventProps(undefined, { flow }).flow).toBe(flow);
      expect(failureEventProps({ code: 'Failed', declineCode: 'fraudulent' }, { flow }).flow).toBe(flow);
    }
  });

  test('never produces [object Object] for the plain objects invokePayments throws', () => {
    // setup_intent_failed shipped `error: String(error)` for exactly this shape
    // (13 events, 09-15/16).
    const props = failureEventProps({
      type: 'api_error',
      code: 'api_key_expired',
      status: 401,
      requestId: 'payments_123',
      message: 'Request failed (401): Expired API Key provided',
    }, W);

    expect(JSON.stringify(props)).not.toContain('[object Object]');
    expect(props).toMatchObject({
      error_code: 'api_key_expired',
      error_type: 'api_error',
      request_id: 'payments_123',
      error_message: 'Request failed (401): Expired API Key provided',
    });
  });

  test("prefers the decline code over the Stripe SDK's generic 'Failed' code", () => {
    // What confirmPayment rethrows for a Radar block.
    expect(
      failureEventProps({ type: 'card_error', code: 'Failed', decline_code: 'fraudulent' }, W)
    ).toMatchObject({ error_code: 'fraudulent', decline_code: 'fraudulent', sdk_code: 'Failed' });
  });

  test('reads the SDK camelCase declineCode too', () => {
    expect(failureEventProps({ code: 'Failed', declineCode: 'insufficient_funds' }, W).error_code).toBe(
      'insufficient_funds'
    );
  });

  test('never reports the SDK enum as `code`', () => {
    const props = failureEventProps({ type: 'card_error', code: 'Failed', declineCode: 'fraudulent' }, W);
    expect(props.code).toBeUndefined();
    expect(props.sdk_code).toBe('Failed');
  });

  test('reads stripeErrorCode when the SDK gives no declineCode (Apple Pay incorrect_zip, 2026-10-18)', () => {
    // The exact shape confirmPlatformPayPayment returned for tahlanalevi's
    // second attempt, which PostHog recorded as error_code "Failed".
    const props = failureEventProps(
      {
        code: 'Failed',
        type: 'card_error',
        stripeErrorCode: 'incorrect_zip',
        message: 'Your card could not be authorized using the postal code provided.',
      },
      { flow: 'wallet_deposit', paymentMethodType: 'apple_pay' }
    );
    expect(props).toMatchObject({
      error_code: 'incorrect_zip',
      code: 'incorrect_zip',
      type: 'card_error',
      error_type: 'card_error',
      sdk_code: 'Failed',
      payment_method_type: 'apple_pay',
    });
    expect(props.decline_code).toBeUndefined();
  });

  test('carries decline_code, code, type and payment_method_type together for a card decline', () => {
    expect(
      failureEventProps(
        {
          code: 'Failed',
          type: 'card_error',
          stripeErrorCode: 'card_declined',
          declineCode: 'insufficient_funds',
          message: 'Your card has insufficient funds.',
        },
        { flow: 'accept_funding', paymentMethodType: 'card' }
      )
    ).toMatchObject({
      flow: 'accept_funding',
      error_code: 'insufficient_funds',
      decline_code: 'insufficient_funds',
      code: 'card_declined',
      type: 'card_error',
      payment_method_type: 'card',
    });
  });

  test('labels an SDK-only failure explicitly instead of a bare generic string', () => {
    const props = failureEventProps({ code: 'Timeout', message: 'timed out' }, W);
    expect(props.error_code).toBe('sdk_timeout');
    expect(props.code).toBeUndefined();
  });

  test('ignores a generic enum that leaked into decline_code', () => {
    // handleStripeError used to copy code -> decline_code for card errors.
    const props = failureEventProps({ type: 'card_error', code: 'Failed', decline_code: 'Failed' }, W);
    expect(props.decline_code).toBeUndefined();
    expect(props.error_code).toBe('sdk_failed');
  });

  test('an Error instance without a code falls back to the fallback code', () => {
    expect(failureEventProps(new Error('Escrow refund did not complete'), W)).toEqual({
      flow: 'wallet_deposit',
      error_code: 'unknown',
      error_message: 'Escrow refund did not complete',
    });
  });

  test('a failure with no thrown error uses the caller-supplied code, not a Stripe message', () => {
    expect(
      failureEventProps(undefined, { flow: 'cancel_refund', fallbackCode: 'refund_incomplete' })
    ).toEqual({
      flow: 'cancel_refund',
      error_code: 'refund_incomplete',
      error_message: 'No error thrown (refund_incomplete)',
    });
    expect(failureEventProps(null, W).error_message).toBe('No error thrown (unknown)');
  });

  test("failureFromLastPaymentError carries the caller's flow", () => {
    expect(
      failureFromLastPaymentError(
        { code: 'Failed', type: 'card_error', declineCode: 'insufficient_funds', message: 'no' },
        'pi_1',
        'payment_sheet',
        'accept_funding'
      )
    ).toMatchObject({ flow: 'accept_funding', error_code: 'insufficient_funds', payment_intent_id: 'pi_1' });
  });

  test('caps error_message length', () => {
    expect(failureEventProps(new Error('x'.repeat(500)), W).error_message).toHaveLength(200);
  });
});

describe('getPaymentIntentIdFromClientSecret', () => {
  test('extracts the PaymentIntent id', () => {
    expect(getPaymentIntentIdFromClientSecret('pi_3UHKpyJekUCspsfJ1frlH8vR_secret_M5dXBb08')).toBe(
      'pi_3UHKpyJekUCspsfJ1frlH8vR'
    );
  });

  test('never returns the secret when the format is unexpected', () => {
    for (const value of ['pi_abc', 'seti_abc_secret_xyz', 'garbage', '', undefined, null, 42]) {
      expect(getPaymentIntentIdFromClientSecret(value)).toBeUndefined();
    }
  });
});
