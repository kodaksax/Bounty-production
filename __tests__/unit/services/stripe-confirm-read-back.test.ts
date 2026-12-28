/**
 * Saved-card confirmation never re-confirms and never guesses (PAY-01, PAY-03).
 *
 * A confirm error is not proof that nothing was charged: the response can be
 * lost after Stripe took the money, and confirming the same intent again
 * only answers payment_intent_unexpected_state. So stripeService confirms
 * once, then reads the PaymentIntent back:
 *   succeeded                         -> success
 *   processing / requires_capture     -> returned as is (callers: pending)
 *   requires_payment_method / canceled -> the decline Stripe recorded
 *   unreadable                        -> PAYMENT_OUTCOME_UNKNOWN, never a decline
 * And without the native SDK outside development it refuses, instead of
 * reporting a payment that never happened.
 */

beforeAll(() => {
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_mock';
});
afterAll(() => {
  delete process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
});

jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(), incrementUserProperty: jest.fn() },
}));
jest.mock('../../../lib/services/performance-service', () => ({
  performanceService: { startMeasurement: jest.fn(), endMeasurement: jest.fn() },
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: { getSession: jest.fn(), refreshSession: jest.fn() },
    functions: { invoke: jest.fn() },
    from: jest.fn(),
  },
  isSupabaseConfigured: true,
}));
jest.mock('../../../lib/config/app', () => ({ DEEP_LINK_SCHEME: 'bounty-test' }));

const mockSdk: any = {};
jest.mock('../../../lib/services/stripe-sdk', () => ({
  ...jest.requireActual('../../../lib/services/stripe-sdk'),
  stripeSdk: {
    initialize: jest.fn().mockResolvedValue(undefined),
    getSDK: jest.fn(() => (Object.keys(mockSdk).length > 0 ? mockSdk : null)),
    getPublishableKey: jest.fn(() => 'pk_test_mock'),
    isSDKAvailable: jest.fn(() => Object.keys(mockSdk).length > 0),
    getKeyMode: jest.fn(() => 'test'),
    getPublishableKeyMode: jest.fn(() => 'test'),
  },
}));

import {
  isPaymentOutcomeUnknown,
  PAYMENT_OUTCOME_UNKNOWN,
  stripeService,
} from '../../../lib/services/stripe-service';

const analytics = () =>
  jest.requireMock('../../../lib/services/analytics-service').analyticsService;
const eventsNamed = (name: string) =>
  analytics().trackEvent.mock.calls.filter((c: any[]) => c[0] === name).map((c: any[]) => c[1]);

const SECRET = 'pi_card123_secret_abc';

function clearSdk() {
  for (const k of Object.keys(mockSdk)) delete mockSdk[k];
}

/** A lost response: the SDK reports its bare enum and no Stripe code. */
const lostResponse = { paymentIntent: null, error: { code: 'Failed', message: 'The network connection was lost.' } };

beforeEach(() => {
  clearSdk();
  jest.clearAllMocks();
  (global as any).fetch = jest.fn().mockResolvedValue({
    ok: true,
    text: async () => JSON.stringify({ ok: true }),
    headers: { get: () => null },
  });
  (global as any).__DEV__ = true;
});

afterAll(() => {
  (global as any).__DEV__ = true;
});

describe('confirmPaymentSecure reads the intent back instead of re-confirming', () => {
  test('a lost response over a charge that went through is a success, confirmed once', async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue(lostResponse);
    mockSdk.retrievePaymentIntent = jest.fn().mockResolvedValue({
      paymentIntent: { status: 'Succeeded', amount: 2000, currency: 'usd', lastPaymentError: null },
    });

    const result = await stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' });

    expect(result.status).toBe('succeeded');
    expect(result.id).toBe('pi_card123');
    expect(mockSdk.confirmPayment).toHaveBeenCalledTimes(1);
    expect(eventsNamed('payment_failed')).toHaveLength(0);
    expect(eventsNamed('payment_completed')).toHaveLength(1);
  });

  test('payment_intent_unexpected_state over a succeeded intent is a success, not "didn\'t go through"', async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue({
      paymentIntent: null,
      error: {
        code: 'Failed',
        type: 'invalid_request_error',
        stripeErrorCode: 'payment_intent_unexpected_state',
        message: 'This PaymentIntent has already succeeded.',
      },
    });
    mockSdk.retrievePaymentIntent = jest.fn().mockResolvedValue({
      paymentIntent: { status: 'Succeeded', lastPaymentError: null },
    });

    await expect(stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' })).resolves.toMatchObject({
      status: 'succeeded',
    });
  });

  test('a charge Stripe is still processing comes back as processing, not as a failure', async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue(lostResponse);
    mockSdk.retrievePaymentIntent = jest.fn().mockResolvedValue({
      paymentIntent: { status: 'Processing', lastPaymentError: null },
    });

    await expect(stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' })).resolves.toMatchObject({
      status: 'processing',
    });
    expect(eventsNamed('payment_failed')).toHaveLength(0);
  });

  test('a decline Stripe recorded on the intent is thrown with its real codes', async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue(lostResponse);
    mockSdk.retrievePaymentIntent = jest.fn().mockResolvedValue({
      paymentIntent: {
        status: 'RequiresPaymentMethod',
        lastPaymentError: {
          code: 'card_declined',
          declineCode: 'insufficient_funds',
          type: 'card_error',
          message: 'Your card has insufficient funds.',
        },
      },
    });

    await expect(stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' })).rejects.toMatchObject({
      type: 'card_error',
      decline_code: 'insufficient_funds',
    });
    // The decline recorded on the intent, tagged with the caller's money flow.
    expect(eventsNamed('payment_failed')[0]).toMatchObject({
      decline_code: 'insufficient_funds',
      flow: 'wallet_deposit',
    });
  });

  test('an unreadable result is PAYMENT_OUTCOME_UNKNOWN, confirmed once, and not counted as a decline', async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue(lostResponse);
    mockSdk.retrievePaymentIntent = jest.fn().mockRejectedValue(new Error('offline'));

    const error = await stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' }).catch((e) => e);

    expect(isPaymentOutcomeUnknown(error)).toBe(true);
    expect(error.code).toBe(PAYMENT_OUTCOME_UNKNOWN);
    expect(error.retryable).toBe(false);
    expect(mockSdk.confirmPayment).toHaveBeenCalledTimes(1);
    expect(eventsNamed('payment_failed')).toHaveLength(0);
  });

  test('an SDK call that throws is read back too', async () => {
    mockSdk.confirmPayment = jest.fn().mockRejectedValue(new Error('socket hang up'));
    mockSdk.retrievePaymentIntent = jest.fn().mockResolvedValue({
      paymentIntent: { status: 'Succeeded', lastPaymentError: null },
    });

    await expect(stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' })).resolves.toMatchObject({
      status: 'succeeded',
    });
    expect(mockSdk.confirmPayment).toHaveBeenCalledTimes(1);
  });

  test("Stripe's own decline is still a decline when the intent can't be read", async () => {
    mockSdk.confirmPayment = jest.fn().mockResolvedValue({
      paymentIntent: null,
      error: {
        code: 'Failed',
        type: 'card_error',
        stripeErrorCode: 'card_declined',
        declineCode: 'generic_decline',
        message: 'Your card was declined.',
      },
    });

    const error = await stripeService.confirmPaymentSecure(SECRET, 'pm_1', undefined, { flow: 'wallet_deposit' }).catch((e) => e);
    expect(isPaymentOutcomeUnknown(error)).toBe(false);
    expect(error).toMatchObject({ decline_code: 'generic_decline' });
  });
});

describe('no SDK outside development (PAY-03)', () => {
  test('confirmPayment refuses instead of reporting a fabricated success', async () => {
    (global as any).__DEV__ = false;

    const error = await stripeService.confirmPayment(SECRET, 'pm_1', undefined, 'wallet_deposit').catch((e) => e);

    expect(error).toMatchObject({ code: 'sdk_unavailable', retryable: false });
    expect(eventsNamed('payment_completed')).toHaveLength(0);
    // The event names the cause, not only that the SDK was missing (#1319).
    const [failed] = eventsNamed('payment_failed');
    expect(JSON.stringify(failed)).toContain('"sdk_code":"');
  });

  test('handleNextAction refuses instead of reporting a fabricated success', async () => {
    (global as any).__DEV__ = false;

    await expect(stripeService.handleNextAction(SECRET)).rejects.toMatchObject({
      code: 'sdk_unavailable',
    });
  });
});
