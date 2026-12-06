/**
 * useWalletDeposit with a charge whose result is unknown (PAY-01, PAY-02).
 *
 *  - Card: processPaymentSecure says pending. The hook must report 'pending'
 *    with the PaymentIntent id (the hire gate saves it and blocks another
 *    charge), credit nothing locally, and show no "Try again" failure.
 *  - Apple Pay: the idempotency attempt id is held until the charge has an
 *    outcome. A retry after a pending (unknown) result sends the SAME id, so
 *    Stripe returns the first PaymentIntent instead of charging again; a new
 *    id is used only once the previous charge is settled.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockProcessPaymentSecure = jest.fn();
const mockDeposit = jest.fn().mockResolvedValue(undefined);
const mockApplePayProcess = jest.fn();

jest.mock('../../../lib/stripe-context', () => ({
  useStripe: () => ({
    processPaymentSecure: (...a: unknown[]) => mockProcessPaymentSecure(...a),
    paymentMethods: [{ id: 'pm_1', type: 'card', card: { brand: 'visa', last4: '4242' } }],
    isLoading: false,
    error: null,
    loadPaymentMethods: jest.fn(),
  }),
}));
jest.mock('../../../lib/wallet-context', () => ({
  useWallet: () => ({ deposit: mockDeposit, refreshFromApi: jest.fn().mockResolvedValue(undefined) }),
}));
jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'tok', user: { id: 'u1' } } }),
}));
jest.mock('../../../lib/services/apple-pay-service', () => ({
  applePayService: {
    isAvailable: jest.fn().mockResolvedValue(true),
    processPayment: (...a: unknown[]) => mockApplePayProcess(...a),
  },
}));
jest.mock('../../../lib/services/stripe-service', () => ({
  stripeService: { isGooglePayAvailable: jest.fn().mockResolvedValue(false) },
}));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useWalletDeposit } = require('../../../hooks/use-wallet-deposit');

beforeEach(() => {
  mockProcessPaymentSecure.mockReset();
  mockApplePayProcess.mockReset();
  mockDeposit.mockClear();
  (global as any).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
});

async function setup() {
  const hook = renderHook(() => useWalletDeposit({ flow: 'wallet_deposit' }));
  // Let the mount-time availability checks settle.
  await act(async () => {});
  return hook;
}

describe('card', () => {
  test('a pending charge is reported as pending, with its id, and nothing is credited', async () => {
    mockProcessPaymentSecure.mockResolvedValue({ success: false, pending: true, paymentIntentId: 'pi_9' });
    const { result } = await setup();

    let outcome: any;
    await act(async () => {
      outcome = await result.current.payWithCard(25);
    });

    expect(outcome).toEqual({ outcome: 'pending', paymentIntentId: 'pi_9' });
    expect(mockDeposit).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
    expect(result.current.successInfo).toBeNull();
    expect(result.current.pendingInfo).toEqual({ amount: 25, via: 'card', paymentIntentId: 'pi_9' });
  });

  test('a decline is still a failure', async () => {
    mockProcessPaymentSecure.mockResolvedValue({
      success: false,
      failure: { error_code: 'generic_decline', decline_code: 'generic_decline', type: 'card_error', error_message: 'x' },
    });
    const { result } = await setup();

    let outcome: any;
    await act(async () => {
      outcome = await result.current.payWithCard(25);
    });

    expect(outcome.outcome).toBe('failed');
    expect(result.current.pendingInfo).toBeNull();
    expect(result.current.error).toMatchObject({ type: 'payment' });
  });
});

describe('Apple Pay attempt id', () => {
  const attemptIdOf = (call: number) => mockApplePayProcess.mock.calls[call][0].attemptId;

  test('a retry after an unknown result reuses the attempt id; a settled charge releases it', async () => {
    mockApplePayProcess
      .mockResolvedValueOnce({ success: false, pending: true, paymentIntentId: 'pi_ap' })
      .mockResolvedValueOnce({ success: true, paymentIntentId: 'pi_ap' })
      .mockResolvedValueOnce({ success: true, paymentIntentId: 'pi_next' });
    const { result } = await setup();

    let first: any;
    await act(async () => {
      first = await result.current.payWithApplePay(20);
    });
    expect(first).toEqual({ outcome: 'pending', paymentIntentId: 'pi_ap' });
    expect(result.current.pendingInfo).toMatchObject({ via: 'applePay', paymentIntentId: 'pi_ap' });
    expect(mockDeposit).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.payWithApplePay(20);
    });
    await act(async () => {
      await result.current.payWithApplePay(20);
    });

    expect(typeof attemptIdOf(0)).toBe('string');
    expect(attemptIdOf(1)).toBe(attemptIdOf(0));
    expect(attemptIdOf(2)).not.toBe(attemptIdOf(0));
  });

  test('a definite failure releases the attempt id', async () => {
    mockApplePayProcess
      .mockResolvedValueOnce({ success: false, error: 'declined', failure: { error_code: 'card_declined', error_message: 'x' } })
      .mockResolvedValueOnce({ success: true, paymentIntentId: 'pi_2' });
    const { result } = await setup();

    await act(async () => {
      await result.current.payWithApplePay(20);
    });
    await act(async () => {
      await result.current.payWithApplePay(20);
    });

    expect(attemptIdOf(1)).not.toBe(attemptIdOf(0));
  });
});
