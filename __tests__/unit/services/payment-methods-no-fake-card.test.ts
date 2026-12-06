/**
 * No made-up card ids outside development (PAY-07).
 *
 * The raw-number fallback in createPaymentMethod never reaches Stripe: it
 * returned `pm_<timestamp>` and the add-card form then said "Payment method
 * added successfully!" while nothing was saved. Outside __DEV__ it now
 * refuses with sdk_unavailable; in development (and these tests' default)
 * the simulated card is kept for local work.
 */

jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/services/performance-service', () => ({
  performanceService: { startMeasurement: jest.fn(), endMeasurement: jest.fn() },
}));
jest.mock('../../../lib/supabase', () => ({
  supabase: { auth: { refreshSession: jest.fn() }, from: jest.fn(), functions: {} },
  isSupabaseConfigured: true,
}));
jest.mock('../../../lib/services/stripe-sdk', () => ({
  ...jest.requireActual('../../../lib/services/stripe-sdk'),
  stripeSdk: {
    initialize: jest.fn().mockResolvedValue(undefined),
    getSDK: jest.fn(() => null),
    getPublishableKey: jest.fn(() => 'pk_test_xxx'),
  },
}));

import { paymentMethodsService } from '../../../lib/services/payment-methods-service';

const card = {
  cardNumber: '4242 4242 4242 4242',
  expiryDate: '12/30',
  securityCode: '123',
  cardholderName: 'Test User',
};

afterEach(() => {
  (global as any).__DEV__ = true;
});

test('outside development the raw-card fallback refuses instead of inventing a pm_ id', async () => {
  (global as any).__DEV__ = false;

  const error = await paymentMethodsService.createPaymentMethod(card).catch((e) => e);

  expect(error).toMatchObject({ code: 'sdk_unavailable', retryable: false });
  expect(error.message).toContain('Nothing was saved');
});

test('in development the simulated card is still available', async () => {
  (global as any).__DEV__ = true;

  const pm = await paymentMethodsService.createPaymentMethod(card);

  expect(pm.id).toMatch(/^pm_/);
});
