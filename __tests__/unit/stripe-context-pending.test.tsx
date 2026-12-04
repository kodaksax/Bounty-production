/**
 * processPaymentSecure reports a charge whose result is unknown as pending,
 * with its PaymentIntent id, never as a failure the payer is invited to retry
 * (PAY-01). The id is what lets the hire gate save the unresolved deposit and
 * refuse a second charge until the server has reconciled it.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../lib/supabase', () => ({
  supabase: { auth: { getSession: jest.fn() }, functions: { invoke: jest.fn() }, from: jest.fn() },
  isSupabaseConfigured: true,
}));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(), incrementUserProperty: jest.fn() },
}));
jest.mock('../../lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockCreateIntent = jest.fn();
const mockConfirm = jest.fn();
jest.mock('../../lib/services/stripe-service', () => {
  const actual = jest.requireActual('../../lib/services/stripe-service');
  return {
    ...actual,
    stripeService: {
      initialize: jest.fn().mockResolvedValue(undefined),
      listPaymentMethods: jest.fn().mockResolvedValue([]),
      createPaymentIntentSecure: (...a: unknown[]) => mockCreateIntent(...a),
      confirmPaymentSecure: (...a: unknown[]) => mockConfirm(...a),
    },
  };
});
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({
    session: { access_token: 'tok', user: { id: 'u1' } },
    isLoading: false,
    isAuthStale: false,
    attemptRefresh: jest.fn(),
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { StripeProvider, useStripe } = require('../../lib/stripe-context');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { paymentOutcomeUnknownError } = require('../../lib/services/stripe-service');

const wrapper = ({ children }: { children: React.ReactNode }) => <StripeProvider>{children}</StripeProvider>;

async function pay() {
  const { result } = renderHook(() => useStripe(), { wrapper });
  await waitFor(() => expect(result.current.isInitialized).toBe(true));
  let outcome: any;
  await act(async () => {
    outcome = await result.current.processPaymentSecure(25, {
      userId: 'u1',
      purpose: 'wallet_deposit',
      paymentMethodId: 'pm_1',
    });
  });
  return outcome;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateIntent.mockResolvedValue({ id: 'pi_123', client_secret: 'pi_123_secret_x', status: 'requires_payment_method' });
});

test('an unreadable confirm result is pending with the intent id, not a failure', async () => {
  mockConfirm.mockRejectedValue(Object.assign(new Error('x'), paymentOutcomeUnknownError('pi_123')));

  const outcome = await pay();

  expect(outcome).toEqual({ success: false, pending: true, paymentIntentId: 'pi_123' });
  expect(outcome.failure).toBeUndefined();
});

test('a charge Stripe is still processing is pending', async () => {
  mockConfirm.mockResolvedValue({ id: 'pi_123', status: 'processing' });

  await expect(pay()).resolves.toEqual({ success: false, pending: true, paymentIntentId: 'pi_123' });
});

test('a real decline is still a failure with its codes', async () => {
  mockConfirm.mockRejectedValue(
    Object.assign(new Error('Your card was declined.'), {
      type: 'card_error',
      code: 'card_declined',
      decline_code: 'generic_decline',
    })
  );

  const outcome = await pay();

  expect(outcome.success).toBe(false);
  expect(outcome.pending).toBeUndefined();
  expect(outcome.failure).toMatchObject({ decline_code: 'generic_decline' });
});

test('success is unchanged', async () => {
  mockConfirm.mockResolvedValue({ id: 'pi_123', status: 'succeeded' });

  await expect(pay()).resolves.toEqual({ success: true, paymentIntentId: 'pi_123' });
});
