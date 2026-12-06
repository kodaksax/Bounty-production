/**
 * Bank withdrawal: one idempotency key per withdrawal, and no false
 * "Withdrawal Failed" (PAY-14).
 *  - A request that times out or loses its connection may have gone through:
 *    it shows "Verifying your withdrawal", and "Check status" re-sends the
 *    SAME key, so the server returns the original transfer instead of paying
 *    out twice.
 *  - A definite refusal (4xx, or a replay of a failed transfer) closes the
 *    attempt: the next try gets a fresh key instead of replaying the failure.
 *  - The key follows the amount: a different amount is a new withdrawal.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'tok', user: { id: 'u1' } } }),
}));
jest.mock('../../hooks/use-connect-eligibility', () => ({
  useConnectEligibility: () => ({
    isFullyOnboarded: true,
    connectedAccountExists: true,
    disabledReason: null,
    requirementsCurrentlyDue: [],
    refresh: jest.fn(),
  }),
}));
jest.mock('../../hooks/use-email-verification', () => ({
  useEmailVerification: () => ({ isEmailVerified: true, canWithdrawFunds: true, userEmail: 'a@b.c' }),
}));
jest.mock('../../hooks/use-payout-methods', () => ({
  usePayoutMethods: () => ({
    bankAccounts: [{ id: 'ba_1', bankName: 'Test Bank', last4: '6789', default: true }],
    minWithdrawal: 1,
    maxWithdrawal: null,
    availableBalance: 100,
    canInstantCashOut: false,
    hasInstantEligibleCard: false,
    instantCashOutEnabled: false,
    isLoading: false,
    refresh: jest.fn().mockResolvedValue(undefined),
    openPayoutDashboard: jest.fn(),
  }),
}));
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({ balance: 100, refreshFromApi: jest.fn().mockResolvedValue(undefined), transactions: [] }),
}));
jest.mock('../../lib/config', () => ({
  config: { features: { walletBalanceSource: 'ledger' }, supabase: { anonKey: 'anon' } },
}));
jest.mock('../../lib/config/api', () => ({ API_BASE_URL: 'https://api.example.com' }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../lib/wallet/helper-wallet', () => ({
  describePayoutSetup: () => ({ title: 'Set up', time: '', who: '', button: 'Set up' }),
  payoutSetupAmount: () => '$0',
  READY_TO_MOVE: { label: 'Ready to move', button: 'Move to my bank' },
}));
jest.mock('../../lib/constants/navigation', () => ({
  getBottomNavBaseClearance: () => 0,
  getBottomNavContentGap: () => 0,
  getBottomNavOccludedHeight: () => 0,
}));
jest.mock('expo-router', () => ({ useFocusEffect: () => {}, useRouter: () => ({ push: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/instant-cash-out-screen', () => ({ InstantCashOutScreen: () => null }));
jest.mock('../../components/payout-methods-screen', () => ({ PayoutMethodsScreen: () => null }));
jest.mock('../../components/ui/email-verification-banner', () => ({ EmailVerificationBanner: () => null }));
jest.mock('../../components/withdraw-method-select', () => ({ WithdrawMethodSelect: () => null }));
jest.mock('../../components/withdraw-now-card', () => ({ WithdrawNowCard: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { View } = require('react-native');
  return {
    KeyboardAvoidingScreen: ({ children }: any) => <View>{children}</View>,
    KeyboardAwareScrollView: ({ children }: any) => <View>{children}</View>,
  };
});
jest.mock('../../components/ui/withdrawal-confirm-sheet', () => {
  const { Text } = require('react-native');
  return {
    WithdrawalConfirmSheet: ({ visible, onConfirm }: any) =>
      visible ? <Text onPress={onConfirm}>Confirm withdrawal</Text> : null,
  };
});
jest.mock('../../components/ui/withdrawal-result-screen', () => {
  const { Text, View } = require('react-native');
  return {
    WithdrawalResultScreen: ({ status, errorMessage, onRetry, onDismiss }: any) => (
      <View>
        <Text>{`result:${status}`}</Text>
        {errorMessage ? <Text>{errorMessage}</Text> : null}
        {onRetry ? <Text onPress={onRetry}>Try Again</Text> : null}
        <Text onPress={onDismiss}>Dismiss</Text>
      </View>
    ),
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { WithdrawWithBankScreen } = require('../../components/withdraw-with-bank-screen');

const sentKeys = () =>
  (global.fetch as jest.Mock).mock.calls.map((c: any[]) => JSON.parse(c[1].body).idempotencyKey);

const aborted = () => Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
const refused = (status: number, body: unknown) =>
  Promise.resolve({ ok: false, status, json: () => Promise.resolve(body) });

async function withdraw(screen: ReturnType<typeof render>, amount: string) {
  fireEvent.changeText(screen.getByLabelText('How much to move'), amount);
  fireEvent.press(screen.getByLabelText(`Move $${amount}.00 to my bank`));
  fireEvent.press(await screen.findByText('Confirm withdrawal'));
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  global.fetch = jest.fn() as unknown as typeof fetch;
});

test('a timed-out withdrawal is "verifying", and checking re-sends the same key', async () => {
  (global.fetch as jest.Mock)
    .mockImplementationOnce(aborted)
    .mockImplementationOnce(() => ok({ transferId: 'tr_1', status: 'pending', duplicate: true }));
  const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} />);

  await withdraw(screen, '25');

  expect(await screen.findByText('Verifying your withdrawal')).toBeTruthy();
  expect(screen.queryByText('result:failure')).toBeNull();

  fireEvent.press(screen.getByText('Check status'));

  expect(await screen.findByText('result:success')).toBeTruthy();
  const [first, second] = sentKeys();
  expect(second).toBe(first);
});

test('a definite refusal gets a fresh key on the next try', async () => {
  (global.fetch as jest.Mock)
    .mockImplementationOnce(() => refused(400, { code: 'insufficient_balance', error: 'Not enough available.' }))
    .mockImplementationOnce(() => ok({ transferId: 'tr_2', status: 'pending' }));
  const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} />);

  await withdraw(screen, '25');
  expect(await screen.findByText('result:failure')).toBeTruthy();

  fireEvent.press(screen.getByText('Try Again'));
  expect(await screen.findByText('result:success')).toBeTruthy();

  const [first, second] = sentKeys();
  expect(second).not.toBe(first);
});

test('a gateway error with no code is "verifying", not a failure with raw text', async () => {
  (global.fetch as jest.Mock).mockImplementationOnce(() => refused(504, { message: 'upstream request timeout' }));
  const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} />);

  await withdraw(screen, '25');

  expect(await screen.findByText('Verifying your withdrawal')).toBeTruthy();
  expect(screen.queryByText(/upstream/)).toBeNull();
});

test('a different amount is a different withdrawal with its own key', async () => {
  (global.fetch as jest.Mock)
    .mockImplementationOnce(aborted)
    .mockImplementationOnce(() => ok({ transferId: 'tr_3', status: 'pending' }));
  const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} />);

  await withdraw(screen, '25');
  fireEvent.press(await screen.findByText('Done'));
  await withdraw(screen, '30');
  await waitFor(() => expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2));

  const [first, second] = sentKeys();
  expect(second).not.toBe(first);
});
