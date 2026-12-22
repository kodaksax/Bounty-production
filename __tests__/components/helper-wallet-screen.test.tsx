/**
 * The Wallet (back on its 2.1.4 layout), the Withdraw screen and the helper's
 * job-page setup card, rendered with the real screens; data hooks are stubbed.
 *
 * Regression: Withdraw said "Stripe Connect Required · Complete Onboarding"
 * and "Pending $0.00" for a helper with $70 held across two jobs.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';
import { JARGON } from '../helpers/jargon';

jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, back: jest.fn(), replace: jest.fn() }),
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
jest.mock('../../components/ui/withdrawal-result-screen', () => ({ WithdrawalResultScreen: () => null }));
jest.mock('../../components/withdraw-now-card', () => ({ WithdrawNowCard: () => null }));
jest.mock('../../components/ui/email-verification-banner', () => ({ EmailVerificationBanner: () => null }));
jest.mock('../../hooks/useForegroundRefresh', () => ({ useForegroundRefresh: () => {} }));
jest.mock('../../hooks/useRouteFocus', () => ({ useRefreshOnReturn: () => {} }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn(async () => {}) } }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { access_token: 't', user: { id: 'helper-16' } }, profile: null }),
}));
jest.mock('../../hooks/use-email-verification', () => ({
  useEmailVerification: () => ({ isEmailVerified: true, canWithdrawFunds: true, userEmail: 'h@example.test' }),
}));

let mockTransactions: any[] = [];
let mockSecureStoreAvailable = true;
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({
    balance: 23.75,
    transactions: mockTransactions,
    refreshFromApi: jest.fn(async () => {}),
    secureStoreAvailable: mockSecureStoreAvailable,
  }),
}));
jest.mock('../../hooks/use-wallet-balance-display', () => ({
  useWalletBalanceDisplay: () => ({
    amountCents: 2375,
    currency: 'usd',
    pendingCents: 0,
    isLoading: false,
    isRefreshing: false,
    isStale: false,
    error: null,
    source: 'ledger',
    hasConnectAccount: true,
    refresh: jest.fn(async () => {}),
  }),
}));
let mockPaymentMethods: any[] = [];
jest.mock('../../lib/stripe-context', () => ({
  useStripe: () => ({ paymentMethods: mockPaymentMethods, isLoading: false, error: null, loadPaymentMethods: jest.fn() }),
}));
jest.mock('../../lib/services/stripe-service', () => ({ stripeService: { formatCardDisplay: () => 'Visa •••• 4242' } }));

type Eligibility = { loading: boolean; error: string | null; isFullyOnboarded: boolean; connectedAccountExists: boolean | null };
let mockEligibility: Eligibility;
jest.mock('../../hooks/use-connect-eligibility', () => ({
  useConnectEligibility: () => ({
    ...mockEligibility,
    detailsSubmitted: false,
    chargesEnabled: false,
    payoutsEnabled: mockEligibility.isFullyOnboarded,
    requirementsCurrentlyDue: [],
    requirementsPendingVerification: [],
    disabledReason: null,
    refresh: jest.fn(async () => {}),
  }),
}));
jest.mock('../../hooks/use-payout-methods', () => ({
  usePayoutMethods: () => ({
    bankAccounts: [],
    minWithdrawal: 1,
    maxWithdrawal: null,
    availableBalance: 23.75,
    canInstantCashOut: false,
    hasInstantEligibleCard: false,
    instantCashOutEnabled: false,
    isLoading: false,
    refresh: jest.fn(async () => {}),
    openPayoutDashboard: jest.fn(async () => ({ ok: true })),
  }),
}));

let mockHelper: any;
jest.mock('../../hooks/use-helper-wallet', () => ({ useHelperWallet: () => mockHelper }));

// jest.setup's react-native FlatList is a bare host element that renders
// nothing; the Wallet is all header + rows, so render them here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockRN = require('react-native');
mockRN.FlatList = function FlatList(props: any) {
  const Header = props.ListHeaderComponent;
  const Empty = props.ListEmptyComponent;
  const data: any[] = props.data ?? [];
  return React.createElement(
    'View',
    { testID: 'flatlist' },
    Header ? React.createElement(Header) : null,
    data.length === 0 && Empty ? React.createElement(Empty) : null,
    ...data.map((item, index) => React.createElement(React.Fragment, { key: props.keyExtractor?.(item) ?? index }, props.renderItem({ item, index })))
  );
};

// eslint-disable-next-line import/first
import { WalletScreen } from '../../app/tabs/wallet-screen';
import { closeInnermost } from '../../hooks/useTabInnerBack';
// eslint-disable-next-line import/first
import { WithdrawWithBankScreen } from '../../components/withdraw-with-bank-screen';

const HELD = [
  { id: 'b1', title: 'Pick up my dry cleaning', amount: 25, posterName: 'Lee', submissionStatus: 'pending' },
  { id: 'b2', title: 'Fix a dripping kitchen tap', amount: 45, posterName: 'Lee', submissionStatus: 'pending' },
];

function helperState(over: Partial<typeof mockHelper> = {}) {
  return {
    heldJobs: HELD,
    helperActivity: true,
    hasPosted: false,
    historyJobs: new Map([['b0', { title: 'Pick up my dry cleaning', posterName: 'Lee' }]]),
    loading: false,
    error: null,
    reload: jest.fn(async () => {}),
    ...over,
  };
}

/** Every string a person could see or hear: text and accessibility labels. */
function allWords(tree: ReturnType<typeof render>): string {
  const out: string[] = [];
  const walk = (node: any) => {
    if (node == null) return;
    if (typeof node === 'string') return void out.push(node);
    if (Array.isArray(node)) return node.forEach(walk);
    for (const k of ['accessibilityLabel', 'accessibilityHint', 'placeholder']) {
      if (typeof node.props?.[k] === 'string') out.push(node.props[k]);
    }
    walk(node.children);
  };
  walk(tree.toJSON());
  return out.join(' | ');
}

beforeEach(() => {
  mockTransactions = [];
  mockSecureStoreAvailable = true;
  mockPaymentMethods = [];
  mockEligibility = { loading: false, error: null, isFullyOnboarded: false, connectedAccountExists: false };
  mockHelper = helperState();
});

describe('Wallet (2.1.4 layout)', () => {
  it('shows the balance card, Linked accounts and Transaction history, as in 2.1.4', () => {
    const screen = render(<WalletScreen />);
    const words = allWords(screen);
    // Two balances (20261203120000): the big figure is the wallet balance;
    // "Available to cash out" sits under it.
    expect(screen.getByText('Wallet balance')).toBeTruthy();
    expect(screen.getByTestId('wallet-cash-out-line')).toBeTruthy();
    expect(screen.getByText('$23.75')).toBeTruthy();
    expect(screen.getByText('Add money')).toBeTruthy();
    expect(screen.getByText('Withdraw')).toBeTruthy();
    expect(screen.getByText('Linked accounts')).toBeTruthy();
    expect(screen.getByText('Add payment method')).toBeTruthy();
    expect(screen.getByText('Transaction history')).toBeTruthy();
    const order = ['Wallet balance', 'Linked accounts', 'Transaction history'].map((w) => words.indexOf(w));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // None of the Nov 29 helper-first sections.
    expect(words).not.toMatch(/On the way to you|Ready to take out|How it reaches your bank|Paying for jobs/);
  });

  // E2E-21: the notice fired on every web session, and its "not stored
  // encrypted" claim was false. It stays gone in the restored layout.
  it('shows no Security Notice even when secure storage is unavailable', () => {
    mockSecureStoreAvailable = false;
    expect(render(<WalletScreen />).queryByText('Security Notice')).toBeNull();
  });

  // E2E-18: "Received · Payment for bounty b2f8c0e0-…" printed a raw id.
  it('never prints a raw id in history, and keeps a real job name', () => {
    mockTransactions = [
      {
        id: 't1',
        type: 'release',
        amount: 23.75,
        date: new Date(),
        details: { title: 'Payment for bounty b2f8c0e0-1111-4222-8333-444455556666', bounty_id: 'b0', status: 'completed' },
      },
      { id: 't2', type: 'escrow', amount: -25, date: new Date(), details: { title: 'Escrow for bounty: Mow my lawn', status: 'completed' } },
      { id: 't3', type: 'platform_fee', amount: -2, date: new Date(), details: { title: 'Escrow for bounty: Mow my lawn', status: 'pending' } },
      { id: 't4', type: 'deposit', amount: 10, date: new Date(), details: { status: 'failed' } },
    ];
    const screen = render(<WalletScreen />);
    expect(screen.getByText('Released')).toBeTruthy();
    expect(screen.getByText('Escrow · Mow my lawn')).toBeTruthy();
    expect(screen.getByText("Bounty's fee · Mow my lawn")).toBeTruthy();
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.queryByText('completed')).toBeNull();
    expect(allWords(screen)).not.toMatch(/b2f8c0e0/);
  });

  // REGRESSION (Whole-Job rerun): Withdraw read "Pending $0.00" while $70 was
  // held for the helper. The restored Wallet still hands it the held jobs.
  it('opens Withdraw with money held for hired jobs counted as on the way', () => {
    const screen = render(<WalletScreen />);
    fireEvent.press(screen.getByText('Withdraw'));
    expect(allWords(screen)).toContain('On the way to you');
    // $25 + $45 held, less Bounty's 8% fee.
    expect(screen.getByText('$64.40')).toBeTruthy();
  });
});

describe('Withdraw', () => {
  it('says what to set up in plain words, with no "Stripe Connect" or "onboarding"', () => {
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />);
    const words = allWords(screen);
    // The title, and the button while no amount is typed.
    expect(screen.getAllByText('Move to my bank')).toHaveLength(2);
    expect(screen.getByText('Add your bank so we can send your $23.75')).toBeTruthy();
    expect(screen.getByText('Add my bank')).toBeTruthy();
    expect(words).not.toMatch(/Stripe Connect|Complete Onboarding|\bACH\b/);
    expect(words).not.toMatch(JARGON);
  });

  // REGRESSION: "Pending $0.00" here while $45 was held for the helper.
  it('counts money held for hired jobs as on the way', () => {
    const screen = render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} onTheWayCents={4140} />);
    const words = allWords(screen);
    expect(words).toContain('On the way to you');
    expect(screen.getByText('$41.40')).toBeTruthy();
    expect(screen.getByText('Add your bank so we can send your $65.15')).toBeTruthy();
    expect(words).not.toMatch(/Not ready yet|Pending/);
  });

  it('uses no jargon once payouts are on', () => {
    mockEligibility = { loading: false, error: null, isFullyOnboarded: true, connectedAccountExists: true };
    const words = allWords(render(<WithdrawWithBankScreen onBack={jest.fn()} balance={23.75} />));
    expect(words).toContain('Arrives in 1–3 business days. No fee.');
    expect(words).not.toMatch(JARGON);
  });
});

describe('Android back (#1170)', () => {
  it('from the middle of a withdrawal returns to the Wallet, not the feed', () => {
    const screen = render(<WalletScreen />);
    // Nothing open: the tab shell goes to the feed, as before.
    expect(closeInnermost('wallet')).toBe(false);
    fireEvent.press(screen.getByText('Withdraw'));
    expect(screen.getAllByText('Move to my bank').length).toBeGreaterThan(0);
    act(() => {
      expect(closeInnermost('wallet')).toBe(true);
    });
    expect(screen.queryByText('Move to my bank')).toBeNull();
    expect(screen.getByText('Withdraw')).toBeTruthy();
    expect(closeInnermost('wallet')).toBe(false);
  });
});

describe("the helper's job page", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { HelperPayoutSetup } = require('../../components/wallet/payout-setup-card');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fireEvent } = require('@testing-library/react-native');

  it('shows the same setup card when there is no payout account, and opens setup', () => {
    const screen = render(<HelperPayoutSetup testID="job-payout-setup" amount="$41.40" />);
    expect(screen.getByText('Add your bank so we can send your $41.40')).toBeTruthy();
    fireEvent.press(screen.getByTestId('job-payout-setup-button'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/wallet/connect/embedded-onboarding',
      params: { hasExistingAccount: 'false' },
    });
  });

  it('shows nothing once payouts are on, or while it checks', () => {
    mockEligibility = { loading: false, error: null, isFullyOnboarded: true, connectedAccountExists: true };
    expect(render(<HelperPayoutSetup testID="job-payout-setup" />).queryByTestId('job-payout-setup')).toBeNull();
    mockEligibility = { loading: true, error: null, isFullyOnboarded: false, connectedAccountExists: null };
    expect(render(<HelperPayoutSetup testID="job-payout-setup" />).queryByTestId('job-payout-setup')).toBeNull();
  });
});
