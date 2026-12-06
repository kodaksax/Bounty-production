/**
 * Apple Pay never calls an authorized charge "failed" without Stripe saying
 * so (PAY-02). After the sheet confirms, the backend's read of the intent
 * decides: succeeded -> success; requires_payment_method / canceled ->
 * failed; anything else, including a status that cannot be read at all,
 * -> pending, which the caller must not answer with another charge.
 */

const mockConfirmPlatformPayPayment = jest.fn();

jest.mock('@stripe/stripe-react-native', () => ({
  confirmPlatformPayPayment: (...args: unknown[]) => mockConfirmPlatformPayPayment(...args),
  isPlatformPaySupported: jest.fn().mockResolvedValue(true),
  PlatformPay: {
    PaymentType: { Immediate: 'Immediate' },
    ContactField: { PostalAddress: 'PostalAddress' },
  },
  PlatformPayError: { Canceled: 'Canceled' },
}));
jest.mock('lib/config/api', () => ({ API_BASE_URL: 'https://api.example.com' }));
jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('lib/services/stripe-sdk', () => ({
  stripeSdk: {
    initialize: jest.fn().mockResolvedValue(undefined),
    isSDKAvailable: jest.fn(() => true),
    getApplePayInitError: jest.fn(() => undefined),
  },
}));
jest.mock('lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn().mockResolvedValue({
        data: { session: { access_token: 'tok', user: { id: 'user-1' } } },
      }),
    },
  },
}));
jest.mock('lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
jest.mock('expo-constants', () => ({ nativeAppVersion: '1.0.0', expoConfig: { version: '1.0.0' } }));

import { applePayService } from 'lib/services/apple-pay-service';

const analytics = () => jest.requireMock('lib/services/analytics-service').analyticsService;
const eventsNamed = (name: string) =>
  analytics().trackEvent.mock.calls.filter((c: any[]) => c[0] === name);

const jsonResponse = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

let fetchMock: jest.Mock;

/** /payment-intent creates pi_1; /confirm answers with `confirm()`. */
function backend(confirm: () => Promise<Response>) {
  fetchMock.mockImplementation(async (url: string) =>
    url.endsWith('/payment-intent') ? jsonResponse({ clientSecret: 'pi_1_secret', paymentIntentId: 'pi_1' }) : confirm()
  );
}

/** Runs the payment, skipping the status poll's back-off delays. */
async function pay() {
  const pending = applePayService.processPayment(
    { amount: 20, description: 'Add Money to Wallet', attemptId: 'attempt_1' },
    'tok'
  );
  await jest.advanceTimersByTimeAsync(30_000);
  return pending;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  fetchMock = jest.fn();
  (global as any).fetch = fetchMock;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

test('a clean confirm whose verification cannot be read is pending, not failed', async () => {
  mockConfirmPlatformPayPayment.mockResolvedValue({ error: null });
  backend(async () => {
    throw new TypeError('Network request failed');
  });

  const result = await pay();

  expect(result).toMatchObject({ success: false, pending: true, paymentIntentId: 'pi_1' });
  expect(eventsNamed('payment_failed')).toHaveLength(0);
});

test('a clean confirm that Stripe is still processing is pending', async () => {
  mockConfirmPlatformPayPayment.mockResolvedValue({ error: null });
  backend(async () => jsonResponse({ success: false, status: 'processing' }));

  await expect(pay()).resolves.toMatchObject({ pending: true, paymentIntentId: 'pi_1' });
});

test('a clean confirm the backend reports as terminally failed is a failure', async () => {
  mockConfirmPlatformPayPayment.mockResolvedValue({ error: null });
  backend(async () => jsonResponse({ success: false, status: 'requires_payment_method' }));

  const result = await pay();

  expect(result.success).toBe(false);
  expect(result.pending).toBeUndefined();
  expect(eventsNamed('payment_failed')).toHaveLength(1);
});

test('a confirm error whose status never settles is pending, not failed', async () => {
  mockConfirmPlatformPayPayment.mockResolvedValue({ error: { code: 'Failed', message: 'timed out' } });
  backend(async () => jsonResponse({ success: false, status: 'requires_action' }));

  await expect(pay()).resolves.toMatchObject({ pending: true, success: false });
  expect(eventsNamed('payment_failed')).toHaveLength(0);
});

test('a native confirm that throws is read back: a charge that went through is a success', async () => {
  mockConfirmPlatformPayPayment.mockRejectedValue(new Error('bridge crashed'));
  backend(async () => jsonResponse({ success: true, status: 'succeeded' }));

  await expect(pay()).resolves.toEqual({ success: true, paymentIntentId: 'pi_1' });
});

test('every backend call carries a timeout signal', async () => {
  mockConfirmPlatformPayPayment.mockResolvedValue({ error: null });
  backend(async () => jsonResponse({ success: true, status: 'succeeded' }));

  await pay();

  expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init.signal).toBeDefined();
  }
});
