/**
 * A card declined with decline_code `fraudulent` is not sent to Stripe again
 * this session (PostHog 2026-12-02: one payer retried 7 times, re-adding the
 * card in between, another 3 times).
 */
import { analyticsService } from '../../../lib/services/analytics-service';
import {
  BLOCKED_CARD_MESSAGE,
  clearBlockedPaymentMethods,
} from '../../../lib/services/payment-method-block';
import { stripeService } from '../../../lib/services/stripe-service';

jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/services/performance-service', () => ({
  performanceService: { startMeasurement: jest.fn(), endMeasurement: jest.fn() },
}));
jest.mock('../../../lib/supabase', () => ({
  supabase: { functions: { invoke: jest.fn() } },
  isSupabaseConfigured: true,
}));
jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: jest.fn().mockRejectedValue(new Error('SDK not available in test environment')),
}));

const trackEvent = analyticsService.trackEvent as jest.Mock;

const SECRET = 'pi_3Abc123456_secret_xyz';
const card = (id: string) => ({
  id,
  card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 },
});

/** What confirmPayment throws for a Radar decline (handleStripeError's shape). */
function fraudulentDecline() {
  return Object.assign(new Error('Your card was declined.'), {
    type: 'card_error',
    code: 'card_declined',
    decline_code: 'fraudulent',
  });
}

let confirmPayment: jest.SpyInstance;

beforeEach(() => {
  clearBlockedPaymentMethods();
  trackEvent.mockClear();
  confirmPayment = jest.spyOn(stripeService, 'confirmPayment');
});

afterEach(() => confirmPayment.mockRestore());

const confirm = (
  pm: ReturnType<typeof card>,
  flow: 'wallet_deposit' | 'bounty_publish' = 'wallet_deposit'
) => stripeService.confirmPaymentSecure(SECRET, pm.id, undefined, { userId: 'u1', paymentMethod: pm, flow });

test('a stopped retry reports the flow of the attempt it stopped, not of the first decline', async () => {
  confirmPayment.mockRejectedValueOnce(fraudulentDecline());
  await expect(confirm(card('pm_A'), 'wallet_deposit')).rejects.toBeTruthy();

  await expect(confirm(card('pm_A'), 'bounty_publish')).rejects.toMatchObject({ retry_blocked: true });
  const blocked = trackEvent.mock.calls.filter(
    ([event, props]) => event === 'payment_failed' && props.retry_blocked === true
  );
  expect(blocked).toHaveLength(1);
  expect(blocked[0][1]).toMatchObject({ flow: 'bounty_publish', stage: 'confirm' });
});

test('after a fraudulent decline the same card is stopped before Stripe, with retry_blocked: true', async () => {
  confirmPayment.mockRejectedValueOnce(fraudulentDecline());
  await expect(confirm(card('pm_A'))).rejects.toMatchObject({ decline_code: 'fraudulent' });
  expect(confirmPayment).toHaveBeenCalledTimes(1);

  await expect(confirm(card('pm_A'))).rejects.toMatchObject({
    message: BLOCKED_CARD_MESSAGE,
    decline_code: 'fraudulent',
    retry_blocked: true,
  });
  expect(confirmPayment).toHaveBeenCalledTimes(1);

  const blockedEvents = trackEvent.mock.calls.filter(
    ([event, props]) => event === 'payment_failed' && props.retry_blocked === true
  );
  expect(blockedEvents).toHaveLength(1);
  expect(blockedEvents[0][1]).toMatchObject({
    error_code: 'fraudulent',
    decline_code: 'fraudulent',
    payment_method_type: 'card',
    paymentMethodId: 'pm_A',
    stage: 'confirm',
  });
  // The stopped attempt has no intent of its own.
  expect(blockedEvents[0][1]).not.toHaveProperty('payment_intent_id');
});

test('the same card re-added (new pm_ id, same brand/last4/expiry) is stopped too', async () => {
  confirmPayment.mockRejectedValueOnce(fraudulentDecline());
  await expect(confirm(card('pm_A'))).rejects.toBeTruthy();

  await expect(confirm(card('pm_B'))).rejects.toMatchObject({ retry_blocked: true });
  expect(confirmPayment).toHaveBeenCalledTimes(1);
});

test('a different card can still be charged', async () => {
  confirmPayment.mockRejectedValueOnce(fraudulentDecline());
  await expect(confirm(card('pm_A'))).rejects.toBeTruthy();

  confirmPayment.mockResolvedValueOnce({ id: 'pi_ok', status: 'succeeded' } as any);
  const other = { id: 'pm_C', card: { brand: 'visa', last4: '1881', exp_month: 4, exp_year: 2030 } };
  await expect(
    stripeService.confirmPaymentSecure(SECRET, other.id, undefined, { paymentMethod: other })
  ).resolves.toMatchObject({ status: 'succeeded' });
});

test('an ordinary decline does not block the card, and its payment_failed is unchanged', async () => {
  confirmPayment.mockRejectedValue(
    Object.assign(new Error('Your card was declined.'), {
      type: 'card_error',
      code: 'card_declined',
      decline_code: 'insufficient_funds',
    })
  );
  await expect(confirm(card('pm_A'))).rejects.toBeTruthy();
  await expect(confirm(card('pm_A'))).rejects.toBeTruthy();
  expect(confirmPayment).toHaveBeenCalledTimes(2);
  expect(trackEvent.mock.calls.some(([, props]) => props?.retry_blocked)).toBe(false);
});
