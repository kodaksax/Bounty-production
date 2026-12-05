/**
 * Add Money with a charge whose result is unknown (PAY-01).
 *
 * The keypad screen used to show "This payment didn't go through" with a
 * retry onto the same card when the confirm response was lost, which could
 * charge twice. Now: no success, no credit, no retry; it says the payment
 * isn't confirmed yet and sends the payer to check their wallet.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

const mockDeposit = jest.fn().mockResolvedValue(undefined);
const mockProcessPaymentSecure = jest.fn();

jest.mock('../../lib/wallet-context', () => ({
  useWallet: jest.fn(() => ({ deposit: mockDeposit, refreshFromApi: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock('../../lib/stripe-context', () => ({
  useStripe: jest.fn(() => ({
    processPaymentSecure: mockProcessPaymentSecure,
    paymentMethods: [{ id: 'pm_test_123', type: 'card' }],
    isLoading: false,
    error: null,
    loadPaymentMethods: jest.fn(),
  })),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: jest.fn(() => ({ session: { access_token: 'test-token', user: { id: 'u1' } } })),
}));
jest.mock('../../lib/config/api', () => ({ API_BASE_URL: 'https://api.example.com' }));
jest.mock('../../lib/config', () => ({ config: { supabase: { anonKey: 'test-anon-key' } } }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));

import { AddMoneyScreen } from '../../components/add-money-screen';

beforeEach(() => {
  jest.clearAllMocks();
  mockProcessPaymentSecure.mockResolvedValue({ success: false, pending: true, paymentIntentId: 'pi_lost' });
});

test('an unconfirmed charge is not a success, not credited and not retried', async () => {
  const onAddMoney = jest.fn();
  const onBack = jest.fn();
  const { getByText, queryByText, getByLabelText } = render(
    <AddMoneyScreen initialAmount="20" onAddMoney={onAddMoney} onBack={onBack} />
  );

  await act(async () => {
    fireEvent.press(getByLabelText('Add money to wallet'));
  });

  await waitFor(() => expect(getByText('Not confirmed yet')).toBeTruthy());
  expect(getByText(/We couldn't confirm your \$20\.00 payment yet\. Check your wallet/)).toBeTruthy();
  expect(queryByText('Success!')).toBeNull();
  expect(queryByText(/didn't go through/)).toBeNull();
  expect(mockDeposit).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.press(getByText('OK'));
  });

  expect(onBack).toHaveBeenCalledTimes(1);
  expect(onAddMoney).not.toHaveBeenCalled();
  expect(mockProcessPaymentSecure).toHaveBeenCalledTimes(1);
});
