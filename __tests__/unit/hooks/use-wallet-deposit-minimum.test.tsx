/**
 * useWalletDeposit refuses a top-up under $0.50 on every payment method
 * before any network call. A $0.30 entry used to reach the payments function
 * (four times) and come back as a raw API error.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockProcessPaymentSecure = jest.fn();
const mockPayWithPaymentSheet = jest.fn();
const mockApplePayProcess = jest.fn();
const mockApplePayAvailable = jest.fn().mockResolvedValue(true);

jest.mock('../../../lib/stripe-context', () => ({
  useStripe: () => ({
    processPaymentSecure: (...a: unknown[]) => mockProcessPaymentSecure(...a),
    paymentMethods: [{ id: 'pm_1', type: 'card', card: { brand: 'visa', last4: '4242' } }],
    isLoading: false,
    error: null,
    loadPaymentMethods: jest.fn().mockResolvedValue(undefined),
  }),
}));
jest.mock('../../../lib/wallet-context', () => ({
  useWallet: () => ({ deposit: jest.fn(), refreshFromApi: jest.fn() }),
}));
jest.mock('../../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'tok', user: { id: 'u1' } } }),
}));
jest.mock('../../../lib/services/apple-pay-service', () => ({
  applePayService: {
    isAvailable: (...a: unknown[]) => mockApplePayAvailable(...a),
    processPayment: (...a: unknown[]) => mockApplePayProcess(...a),
  },
}));
jest.mock('../../../lib/services/stripe-service', () => ({
  stripeService: {
    isGooglePayAvailable: jest.fn().mockResolvedValue(false),
    payWithPaymentSheet: (...a: unknown[]) => mockPayWithPaymentSheet(...a),
  },
}));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useWalletDeposit } = require('../../../hooks/use-wallet-deposit');

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).fetch = jest.fn();
});

test.each(['payWithCard', 'payWithPaymentSheet', 'payWithApplePay'])(
  '%s($0.30) shows the minimum and makes no network call',
  async method => {
    const { result } = renderHook(() => useWalletDeposit({ flow: 'wallet_deposit' }));
    let outcome: any;
    await act(async () => {
      outcome = await result.current[method](0.3);
    });

    expect(outcome).toMatchObject({ outcome: 'failed', failure: { error_code: 'amount_below_minimum' } });
    expect(result.current.error).toMatchObject({
      message: 'The minimum top-up is $0.50',
      code: 'amount_below_minimum',
    });
    expect(mockProcessPaymentSecure).not.toHaveBeenCalled();
    expect(mockPayWithPaymentSheet).not.toHaveBeenCalled();
    expect(mockApplePayProcess).not.toHaveBeenCalled();
    expect(mockApplePayAvailable).toHaveBeenCalledTimes(1); // the mount check only
    expect((global as any).fetch).not.toHaveBeenCalled();
  }
);

test('$0.49 is refused and $0.50 goes through to the card charge', async () => {
  mockProcessPaymentSecure.mockResolvedValue({ success: false });
  const { result } = renderHook(() => useWalletDeposit({ flow: 'wallet_deposit' }));

  await act(async () => {
    await result.current.payWithCard(0.49);
  });
  expect(mockProcessPaymentSecure).not.toHaveBeenCalled();

  await act(async () => {
    await result.current.payWithCard(0.5);
  });
  expect(mockProcessPaymentSecure).toHaveBeenCalledWith(0.5, expect.anything());
});
