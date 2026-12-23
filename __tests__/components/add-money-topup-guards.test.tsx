/**
 * Add Money: a top-up under $0.50 is refused on the device, and a card
 * declined as fraudulent gets fixed copy and no "Try again".
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockProcessPaymentSecure = jest.fn();

jest.mock('../../lib/wallet-context', () => ({
  useWallet: jest.fn(() => ({
    deposit: jest.fn().mockResolvedValue(undefined),
    refreshFromApi: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('../../lib/stripe-context', () => ({
  useStripe: jest.fn(() => ({
    processPaymentSecure: mockProcessPaymentSecure,
    paymentMethods: [
      { id: 'pm_card_1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2030 } },
    ],
    isLoading: false,
    error: null,
    loadPaymentMethods: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: jest.fn(() => ({ session: { access_token: 'test-token', user: { id: 'u1' } } })),
}));
jest.mock('../../lib/config/api', () => ({ API_BASE_URL: 'https://api.example.com' }));
jest.mock('../../lib/config', () => ({ config: { supabase: { anonKey: 'test-anon-key' } } }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));
jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));

import { AddMoneyScreen } from '../../components/add-money-screen';

beforeEach(() => {
  mockProcessPaymentSecure.mockReset();
  jest.spyOn(global, 'fetch' as any).mockResolvedValue({ ok: true, json: async () => ({}) } as any);
});
afterEach(() => (global.fetch as any).mockRestore?.());

const pay = async (amount: string) => {
  const screen = render(<AddMoneyScreen initialAmount={amount} />);
  await act(async () => {
    fireEvent.press(screen.getByLabelText('Add money to wallet'));
  });
  return screen;
};

test('$0.30 shows the minimum before any network call', async () => {
  const { getByText } = await pay('0.30');
  expect(getByText('The minimum top-up is $0.50')).toBeTruthy();
  expect(mockProcessPaymentSecure).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('$0.50 is charged', async () => {
  mockProcessPaymentSecure.mockResolvedValue({ success: true, paymentIntentId: 'pi_1' });
  await pay('0.50');
  await waitFor(() =>
    expect(mockProcessPaymentSecure).toHaveBeenCalledWith(0.5, expect.objectContaining({ paymentMethodId: 'pm_card_1' }))
  );
});

const decline = (declineCode: string) => ({
  success: false,
  error: 'Your card was declined.',
  failure: {
    error_code: declineCode,
    decline_code: declineCode,
    code: 'card_declined',
    type: 'card_error',
    payment_method_type: 'card',
    error_message: 'Your card was declined.',
  },
});

test('a fraudulent decline shows the fixed copy and offers no retry', async () => {
  mockProcessPaymentSecure.mockResolvedValue(decline('fraudulent'));
  const { findByText, queryByLabelText } = await pay('20');
  expect(await findByText("This card can't be used on Bounty.")).toBeTruthy();
  expect(await findByText('Try a different card.')).toBeTruthy();
  expect(queryByLabelText('Try Again')).toBeNull();
});

test('an ordinary decline still offers a retry', async () => {
  mockProcessPaymentSecure.mockResolvedValue(decline('generic_decline'));
  const { findByLabelText } = await pay('20');
  expect(await findByLabelText('Try Again')).toBeTruthy();
});

test('a decline says why, instead of the generic payment error', async () => {
  mockProcessPaymentSecure.mockResolvedValue(decline('insufficient_funds'));
  const { findByText, queryByText } = await pay('20');
  expect(await findByText("This card doesn't have enough funds.")).toBeTruthy();
  expect(queryByText(/check your payment details/i)).toBeNull();
  expect(queryByText('Something Went Wrong')).toBeNull();
});

test('card payments being unavailable says nothing was charged', async () => {
  mockProcessPaymentSecure.mockResolvedValue({
    success: false,
    failure: { error_code: 'sdk_unavailable', code: 'sdk_unavailable', type: 'api_error', payment_method_type: 'card' },
  });
  const { findByText } = await pay('20');
  expect(await findByText("Card payments aren't available here right now.")).toBeTruthy();
  expect(await findByText('Nothing was charged. Please try again later.')).toBeTruthy();
});

test('a payment that may have gone through offers no retry', async () => {
  mockProcessPaymentSecure.mockResolvedValue({
    success: false,
    failure: { error_code: 'payment_intent_unexpected_state', code: 'payment_intent_unexpected_state', type: 'invalid_request_error', payment_method_type: 'card' },
  });
  const { findByText, queryByLabelText } = await pay('20');
  expect(await findByText('Check your wallet before trying again.')).toBeTruthy();
  expect(queryByLabelText('Try Again')).toBeNull();
});

test('the amount header reads ADD CASH', () => {
  const { getByText } = render(<AddMoneyScreen />);
  expect(getByText('ADD CASH')).toBeTruthy();
});
