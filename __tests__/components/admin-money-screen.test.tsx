/**
 * Money section (FIN-12/14/15): read-only, refund rows carry a label and no
 * button, failed reads say "Couldn't check", and a payout row opens Withdrawal
 * recovery with its ids filled in.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockPush = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  useLocalSearchParams: () => mockParams,
}));
jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));
jest.mock('../../components/admin/AdminHeader', () => ({ AdminHeader: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/admin/ReconciliationFindingsSection', () => ({
  ReconciliationFindingsSection: () => null,
}));

const mockClient = {
  summary: jest.fn(),
  held: jest.fn(),
  releases: jest.fn(),
  payouts: jest.fn(),
  funding: jest.fn(),
  disputes: jest.fn(),
};
jest.mock('../../lib/admin/moneyClient', () => ({
  ...jest.requireActual('../../lib/admin/moneyClient'),
  moneyClient: mockClient,
}));

import MoneyRoute from '../../app/admin/money';
import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';

const Screen = () => (
  <AdminSheetProvider>
    <MoneyRoute />
  </AdminSheetProvider>
);

const SUMMARY = {
  ok: true,
  data: {
    held: { ok: true, data: { total: 35, bounties: 2, bountiesWithMoney: 2 } },
    liquidity: { ok: true, data: { stripe: { available: 219, pending: 0, capturedAt: '2026-12-11T20:00:00Z', ageMinutes: 30 }, stripeError: null, wallets: { external: { balance: 55.36, withdrawable: 40, accounts: 3 } } } },
    fee: { ok: true, data: { expectedRate: 0.08, checked: 20, atExpected: 20, below: 0, above: 0, missing: 0, minRate: 0.08, maxRate: 0.08, latestAt: null } },
  },
};

const HELD = [
  { bountyId: 'b-ended', title: 'Fence repair', cls: 'external', bountyStatus: 'cancelled', posterId: 'p', posterName: 'pat', helperId: null, helperName: null, reason: 'wallet_escrow_held', architecture: 'v1', held: 25, heldSince: '2026-11-01T00:00:00Z', daysHeld: 40, needsRefundDecision: true, refundDecisionReason: 'Job ended (cancelled) with money still held', stripePaymentIntentId: null, stripeChargeId: null },
  { bountyId: 'b-live', title: 'Dog walk', cls: 'external', bountyStatus: 'in_progress', posterId: 'p', posterName: 'pat', helperId: 'h', helperName: 'hal', reason: 'stripe_payment_captured', architecture: 'v2', held: 10, heldSince: '2026-12-10T00:00:00Z', daysHeld: 1, needsRefundDecision: false, refundDecisionReason: null, stripePaymentIntentId: 'pi_1', stripeChargeId: 'ch_1' },
];

const PAYOUT = { transactionId: 'tx-failed', userId: 'u-1', userName: 'hal', cls: 'external', amount: 38, status: 'failed', settlementState: 'stripe_failed', stripeTransferId: null, stripePayoutId: null, stripePayoutStatus: null, stripeConnectAccountId: 'acct_1', payoutMethod: 'standard', failureCode: 'balance_insufficient', transferStatus: 'permanently_failed', retryCount: 3, balanceNow: 50, withdrawableNow: 50, accountStatus: 'active', balanceFrozen: false, openFindings: 1, createdAt: '2026-11-13T00:00:00Z', canForceRetry: true, canMarkSettled: true, canReverseTransfer: false };

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  mockClient.summary.mockResolvedValue(SUMMARY);
  mockClient.held.mockResolvedValue({ ok: true, data: HELD });
  mockClient.releases.mockResolvedValue({ ok: true, data: [] });
  mockClient.payouts.mockResolvedValue({ ok: true, data: [PAYOUT] });
});

test('Held: customers by default, total, and a refund label with no refund button', async () => {
  const s = render(<Screen />);
  await waitFor(() => expect(s.getByText('2 jobs · $35.00 held')).toBeTruthy());
  expect(mockClient.held).toHaveBeenCalledWith('external');
  expect(s.getByText('NEEDS REFUND DECISION')).toBeTruthy();
  expect(s.getByText('Job ended (cancelled) with money still held')).toBeTruthy();
  expect(s.queryByText(/^Refund/)).toBeNull();
  expect(s.queryByText(/Settle/)).toBeNull();
});

test("a failed read says couldn't check, not 0", async () => {
  mockClient.held.mockResolvedValue({ ok: false, error: 'permission denied' });
  const s = render(<Screen />);
  await waitFor(() => expect(s.getByText("Couldn't check held money: permission denied")).toBeTruthy());
  expect(s.queryByText(/\$0\.00 held/)).toBeNull();
});

test('liquidity and fee tiles show Stripe available against customer wallets', async () => {
  const s = render(<Screen />);
  await waitFor(() => expect(s.getByText('$219.00')).toBeTruthy());
  expect(s.getByText('customers hold $55.36')).toBeTruthy();
  expect(s.getByText('20 of 20 at 8%')).toBeTruthy();
});

test('a payout row opens Withdrawal recovery with its ids', async () => {
  mockParams = { tab: 'releases' };
  const s = render(<Screen />);
  await waitFor(() => expect(s.getByText('Retry payout…')).toBeTruthy());
  expect(s.queryByText('Reverse transfer…')).toBeNull();
  fireEvent.press(s.getByText('Retry payout…'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/admin/withdrawal-recovery',
    params: { action: 'force_retry', transactionId: 'tx-failed', userId: 'u-1' },
  });
});
