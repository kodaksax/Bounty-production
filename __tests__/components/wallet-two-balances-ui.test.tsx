/**
 * Two wallet balances (20261203120000_wallet_two_balances.sql), as the person
 * sees them: the Wallet shows "Wallet balance" and "Available to cash out",
 * offers "Return unspent money to my card" only when there is unspent added
 * money, and the Withdraw screen explains in one line why part of the wallet
 * can't be cashed out, without naming any fraud rule. Real screens; data
 * hooks stubbed.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import * as React from 'react';

jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useFocusEffect: () => {},
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../components/connection-status', () => ({ ConnectionStatus: () => null }));
jest.mock('../../components/ui/PayoutFailedBanner', () => ({ PayoutFailedBanner: () => null }));
jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));
jest.mock('../../components/transaction-history-screen', () => ({ TransactionHistoryScreen: () => null }));
jest.mock('../../components/add-money-screen', () => ({ AddMoneyScreen: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => ({
  PaymentMethodSkeleton: () => null,
  TransactionsListSkeleton: () => null,
}));
jest.mock('../../components/replay-mask', () => ({ withReplayMask: (c: unknown) => c }));
jest.mock('../../components/instant-cash-out-screen', () => ({ InstantCashOutScreen: () => null }));
jest.mock('../../components/payout-methods-screen', () => ({ PayoutMethodsScreen: () => null }));
jest.mock('../../components/ui/withdrawal-confirm-sheet', () => ({ WithdrawalConfirmSheet: () => null }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 'tok', user: { id: '11111111-1111-1111-1111-111111111111' } } }),
}));
jest.mock('../../hooks/use-email-verification', () => ({
  useEmailVerification: () => ({ isEmailVerified: true, canWithdrawFunds: true, userEmail: 'h@example.test' }),
}));

let mockSplit = { withdrawableBalance: 10, cashOutAvailable: 10, refundableToCard: 13.75 };
const mockRefresh = jest.fn(async () => {});
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({
    balance: 23.75,
    balanceSplit: mockSplit,
    transactions: [],
    refreshFromApi: mockRefresh,
    secureStoreAvailable: true,
  }),
}));
jest.mock('../../hooks/use-wallet-balance-display', () => ({
  useWalletBalanceDisplay: () => ({
    amountCents: 2375, currency: 'usd', pendingCents: 0, isLoading: false, isRefreshing: false,
    isStale: false, error: null, source: 'ledger', hasConnectAccount: true, refresh: jest.fn(async () => {}),
  }),
}));
jest.mock('../../lib/stripe-context', () => ({
  useStripe: () => ({ paymentMethods: [], isLoading: false, error: null, loadPaymentMethods: jest.fn() }),
}));
jest.mock('../../lib/services/stripe-service', () => ({ stripeService: { formatCardDisplay: () => 'Visa •••• 4242' } }));
jest.mock('../../hooks/use-connect-eligibility', () => ({
  useConnectEligibility: () => ({
    loading: false, error: null, isFullyOnboarded: true, connectedAccountExists: true, detailsSubmitted: true,
    chargesEnabled: true, payoutsEnabled: true, requirementsCurrentlyDue: [], requirementsPendingVerification: [],
    disabledReason: null, refresh: jest.fn(async () => {}),
  }),
}));
let mockServerCashOut: number | null = 10;
jest.mock('../../hooks/use-payout-methods', () => ({
  usePayoutMethods: () => ({
    bankAccounts: [{ id: 'ba_1', bankName: 'Bank', last4: '6789', default: true }],
    minWithdrawal: 1, maxWithdrawal: null, availableBalance: mockServerCashOut,
    canInstantCashOut: false, hasInstantEligibleCard: false, instantCashOutEnabled: false, isLoading: false,
    refresh: jest.fn(async () => {}), openPayoutDashboard: jest.fn(async () => ({ ok: true })),
  }),
}));
jest.mock('../../hooks/use-helper-wallet', () => ({
  useHelperWallet: () => ({ heldJobs: [], helperActivity: false, hasPosted: false, historyJobs: new Map(), loading: false, error: null, reload: jest.fn(async () => {}) }),
}));
const mockRefundUnspentToCard = jest.fn();
jest.mock('../../lib/services/wallet-balance-split', () => ({
  ...jest.requireActual('../../lib/services/wallet-balance-split'),
  refundUnspentToCard: (...args: unknown[]) => mockRefundUnspentToCard(...args),
  withdrawableAfterProps: async () => ({ withdrawable_balance_after: null }),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockRN = require('react-native');
mockRN.FlatList = function FlatList(props: any) {
  const Header = props.ListHeaderComponent;
  return React.createElement('View', { testID: 'flatlist' }, Header ? React.createElement(Header) : null);
};

// eslint-disable-next-line import/first
import { WalletScreen } from '../../app/tabs/wallet-screen';
// eslint-disable-next-line import/first
import { WithdrawWithBankScreen } from '../../components/withdraw-with-bank-screen';
// eslint-disable-next-line import/first
import { WALLET_COPY } from '../../lib/services/wallet-balance-split';

function allText(tree: ReturnType<typeof render>): string {
  const out: string[] = [];
  const walk = (node: any) => {
    if (node == null) return;
    if (typeof node === 'string') return void out.push(node);
    if (Array.isArray(node)) return node.forEach(walk);
    walk(node.children);
  };
  walk(tree.toJSON());
  return out.join(' ');
}

// Words that would name the anti-fraud rules to the person.
const RULE_WORDS = /fraud|linked|fingerprint|same card|device|\bIP\b|72|velocity|suspicious/i;

beforeEach(() => {
  mockSplit = { withdrawableBalance: 10, cashOutAvailable: 10, refundableToCard: 13.75 };
  mockServerCashOut = 10;
  mockRefundUnspentToCard.mockReset();
  mockRefresh.mockClear();
});

describe('Wallet screen', () => {
  it('shows "Wallet balance" and "Available to cash out"', () => {
    const screen = render(<WalletScreen />);
    expect(screen.getByText('Wallet balance')).toBeTruthy();
    expect(screen.getByLabelText('Wallet balance: $23.75')).toBeTruthy();
    expect(allText(screen)).toContain('Available to cash out: $10.00');
  });

  it('offers to return unspent added money only when there is some', () => {
    expect(render(<WalletScreen />).queryByText(WALLET_COPY.refundAction)).toBeTruthy();
    mockSplit = { withdrawableBalance: 23.75, cashOutAvailable: 23.75, refundableToCard: 0 };
    expect(render(<WalletScreen />).queryByText(WALLET_COPY.refundAction)).toBeNull();
  });

  it('confirms, sends, and reports the result in plain words', async () => {
    mockRefundUnspentToCard.mockResolvedValue({
      refundedAmount: 13.75, pendingAmount: 0, failedAmount: 0, supportAmount: 0, newBalance: 10, withdrawableBalance: 10,
    });
    const screen = render(<WalletScreen />);
    fireEvent.press(screen.getByText(WALLET_COPY.refundAction));
    expect(screen.getByText('Send $13.75 back to the card you paid with?')).toBeTruthy();
    fireEvent.press(screen.getByText('Yes, send it back'));
    await waitFor(() => expect(mockRefundUnspentToCard).toHaveBeenCalledWith());
    await waitFor(() => expect(allText(screen)).toContain('$13.75 is on its way back to your card'));
    expect(mockRefresh).toHaveBeenCalledWith('tok', { force: true });
  });

  it('"Not now" sends nothing', () => {
    const screen = render(<WalletScreen />);
    fireEvent.press(screen.getByText(WALLET_COPY.refundAction));
    fireEvent.press(screen.getByText('Not now'));
    expect(mockRefundUnspentToCard).not.toHaveBeenCalled();
  });

  // #1211: a filled Withdraw next to "Available to cash out: $0.00" read as
  // the thing to do. With nothing to cash out it is the outline style, still
  // tappable; the Withdraw screen says why.
  describe('Withdraw weight (#1211)', () => {
    // Flattened by hand: this suite's react-native mock has no working StyleSheet.flatten.
    const background = (screen: ReturnType<typeof render>) =>
      ([] as any[])
        .concat(screen.getByTestId('wallet-withdraw-button').props.style)
        .flat(Infinity)
        .reduce((acc: any, s: any) => ({ ...acc, ...(s || {}) }), {}).backgroundColor;

    it('is the outline style when nothing can be cashed out, and still opens', () => {
      mockSplit = { withdrawableBalance: 0, cashOutAvailable: 0, refundableToCard: 23.75 };
      const screen = render(<WalletScreen />);
      expect(allText(screen)).toContain('Available to cash out: $0.00');
      const button = screen.getByTestId('wallet-withdraw-button');
      expect(background(screen)).toBe('transparent');
      expect(button.props.accessibilityHint).toContain('Nothing can be cashed out yet');
      fireEvent.press(button);
      expect(screen.queryByTestId('wallet-withdraw-button')).toBeNull();
    });

    it('stays filled when there is money to cash out', () => {
      const screen = render(<WalletScreen />);
      expect(background(screen)).not.toBe('transparent');
      expect(screen.getByTestId('wallet-withdraw-button').props.accessibilityHint).toBe(
        'Transfer funds from your wallet to your bank account'
      );
    });

    it('stays filled while the split has not been read (no guessed $0)', () => {
      mockSplit = null as any;
      const screen = render(<WalletScreen />);
      expect(background(screen)).not.toBe('transparent');
    });
  });
});

describe('Withdraw screen', () => {
  it('explains in one line why part of the wallet cannot be cashed out', () => {
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />);
    const note = screen.getByTestId('withdraw-cash-out-note');
    const text = allText(screen);
    expect(text).toContain("$13.75 of your wallet can't be cashed out");
    expect(text).toContain('only money you earn from completed bounties can');
    expect(String(note.props.children)).not.toMatch(RULE_WORDS);
  });

  it('shows no explanation when everything can be cashed out', () => {
    mockServerCashOut = 23.75;
    mockSplit = { withdrawableBalance: 23.75, cashOutAvailable: 23.75, refundableToCard: 0 };
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />);
    expect(screen.queryByTestId('withdraw-cash-out-note')).toBeNull();
  });

  it('"Max" fills what can be cashed out, not the whole wallet', () => {
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />);
    fireEvent.press(screen.getByLabelText('Withdraw maximum balance'));
    expect(screen.getByDisplayValue('10.00')).toBeTruthy();
  });

  it('never falls back to the whole balance before the server answers', () => {
    mockServerCashOut = null;
    mockSplit = { withdrawableBalance: 4, cashOutAvailable: 4, refundableToCard: 19.75 };
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />);
    fireEvent.press(screen.getByLabelText('Withdraw maximum balance'));
    expect(screen.getByDisplayValue('4.00')).toBeTruthy();
  });
});
