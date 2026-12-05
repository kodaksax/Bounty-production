/**
 * The wallet top-up path (processPaymentSecure) stops a card declined as
 * fraudulent this session before it creates a PaymentIntent: no request.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockCreateIntent = jest.fn();
const mockConfirm = jest.fn();
const mockTrackEvent = jest.fn().mockResolvedValue(undefined);

const savedCard = {
  id: 'pm_new',
  type: 'card',
  card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 },
};

jest.mock('../../lib/services/stripe-service', () => ({
  stripeService: {
    initialize: jest.fn().mockResolvedValue(undefined),
    listPaymentMethods: jest.fn(async () => [savedCard]),
    createPaymentIntentSecure: (...a: unknown[]) => mockCreateIntent(...a),
    confirmPaymentSecure: (...a: unknown[]) => mockConfirm(...a),
  },
}));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => mockTrackEvent(...a) },
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({
    session: { access_token: 'tok', user: { id: 'u1' } },
    isLoading: false,
    isAuthStale: false,
    attemptRefresh: jest.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { StripeProvider, useStripe } = require('../../lib/stripe-context');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const block = require('../../lib/services/payment-method-block');

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <StripeProvider>{children}</StripeProvider>
);

beforeEach(() => {
  block.clearBlockedPaymentMethods();
  mockCreateIntent.mockReset();
  mockConfirm.mockReset();
  mockTrackEvent.mockClear();
});

test('a re-added copy of a blocked card returns the blocked failure without creating an intent', async () => {
  // Declined as fraudulent earlier this session under its old pm_ id.
  block.blockPaymentMethod(
    { id: 'pm_old', card: savedCard.card },
    {
      error_code: 'fraudulent',
      decline_code: 'fraudulent',
      code: 'card_declined',
      type: 'card_error',
      payment_method_type: 'card',
      error_message: 'Your card was declined.',
      payment_intent_id: 'pi_first',
    }
  );

  const { result } = renderHook(() => useStripe(), { wrapper });
  await act(async () => {
    await result.current.loadPaymentMethods();
  });
  await waitFor(() => expect(result.current.paymentMethods).toHaveLength(1));

  let outcome: any;
  await act(async () => {
    outcome = await result.current.processPaymentSecure(25, {
      flow: 'wallet_deposit',
      userId: 'u1',
      purpose: 'wallet_deposit',
      paymentMethodId: 'pm_new',
    });
  });

  expect(mockCreateIntent).not.toHaveBeenCalled();
  expect(mockConfirm).not.toHaveBeenCalled();
  expect(outcome).toMatchObject({
    success: false,
    error: "This card can't be used on Bounty. Try a different card.",
    failure: { decline_code: 'fraudulent', retry_blocked: true },
  });
  expect(mockTrackEvent).toHaveBeenCalledWith(
    'payment_failed',
    expect.objectContaining({
      retry_blocked: true,
      decline_code: 'fraudulent',
      stage: 'initiate',
      amount: 25,
      paymentMethodId: 'pm_new',
      flow: 'wallet_deposit',
    })
  );
});

test('an unblocked card is passed to confirmPaymentSecure with its details', async () => {
  mockCreateIntent.mockResolvedValue({ id: 'pi_1', client_secret: 'pi_1_secret_x' });
  mockConfirm.mockResolvedValue({ id: 'pi_1', status: 'succeeded' });

  const { result } = renderHook(() => useStripe(), { wrapper });
  await act(async () => {
    await result.current.loadPaymentMethods();
  });
  await waitFor(() => expect(result.current.paymentMethods).toHaveLength(1));

  await act(async () => {
    await result.current.processPaymentSecure(25, { flow: 'bounty_publish', userId: 'u1', paymentMethodId: 'pm_new' });
  });

  expect(mockCreateIntent).toHaveBeenCalledTimes(1);
  expect(mockConfirm).toHaveBeenCalledWith('pi_1_secret_x', 'pm_new', undefined, {
    userId: 'u1',
    flow: 'bounty_publish',
    paymentMethod: savedCard,
  });
});
