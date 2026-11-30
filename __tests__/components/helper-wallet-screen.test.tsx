/**
 * The Wallet and Withdraw screens as a helper sees them (feat/helper-wallet),
 * rendered with the real screens; data hooks are stubbed.
 *
 * Regression: a helper with $70 held across two jobs saw "Balance $0.00",
 * "Add money" first and "Linked accounts · Add payment method"; Withdraw said
 * "Stripe Connect Required · Complete Onboarding".
 */
import { fireEvent, render } from '@testing-library/react-native';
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
jest.mock('../../components/ui/skeleton-loaders', () => ({ PaymentMethodSkeleton: () => null }));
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
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({ balance: 23.75, transactions: mockTransactions, refreshFromApi: jest.fn(async () => {}) }),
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
  mockPaymentMethods = [];
  mockEligibility = { loading: false, error: null, isFullyOnboarded: false, connectedAccountExists: false };
  mockHelper = helperState();
});

describe('Wallet, as a helper', () => {
  it('leads with what is on the way and ready to move; no "Add money"', () => {
    const screen = render(<WalletScreen />);
    expect(screen.getByTestId('wallet-on-the-way-amount').props.children).toBe('$64.40');
    expect(screen.getByText('2 jobs waiting for approval')).toBeTruthy();
    expect(screen.getByText('Pick up my dry cleaning')).toBeTruthy();
    expect(screen.getByText('Fix a dripping kitchen tap')).toBeTruthy();
    expect(screen.getByTestId('wallet-ready-to-move-amount').props.children).toBe('$23.75');
    expect(screen.queryByText('Add money')).toBeNull();
    expect(screen.queryByText(/payment method/i)).toBeNull();
    expect(screen.queryByText('Security Notice')).toBeNull();
  });

  // REGRESSION (Whole-Job Test rerun 2026-11-29): 2 of 2 first-time helpers
  // couldn't say what was on the way, what was ready, or how it reaches their bank.
  it('always shows the three lines, in order: on the way, ready to take out, how it reaches your bank', () => {
    const words = allWords(render(<WalletScreen />));
    const order = ['On the way to you', 'Ready to take out', 'How it reaches your bank'].map((w) => words.indexOf(w));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(words).toContain('Add your bank so we can send your $88.15');
    expect(words).not.toMatch(/Stripe Connect|Complete Onboarding|onboarding|Pending/);
    expect(words).not.toMatch(JARGON);

    // A helper with nothing held yet still sees the line, at $0.00.
    mockHelper = helperState({ heldJobs: [] });
    const fresh = render(<WalletScreen />);
    expect(fresh.getByTestId('wallet-on-the-way-empty')).toBeTruthy();
    expect(fresh.getByTestId('wallet-on-the-way-amount').props.children).toBe('$0.00');
    expect(fresh.getByText("Nothing yet. When someone hires you, what you'll get shows here.")).toBeTruthy();
    expect(fresh.getByText('Add your bank so we can send your $23.75')).toBeTruthy();

    // While the jobs load, no $0.00 that might be wrong.
    mockHelper = helperState({ heldJobs: [], loading: true });
    expect(render(<WalletScreen />).queryByTestId('wallet-on-the-way-empty')).toBeNull();
  });

  it('shows the setup card, and not "Move to my bank", only without a payout account', () => {
    const without = render(<WalletScreen />);
    expect(without.getByTestId('payout-setup-card')).toBeTruthy();
    expect(without.getByText('Add your bank so we can send your $88.15')).toBeTruthy();
    expect(without.getByText('Add my bank')).toBeTruthy();
    expect(without.queryByText('Move to my bank')).toBeNull();

    mockEligibility = { loading: false, error: null, isFullyOnboarded: true, connectedAccountExists: true };
    const withAccount = render(<WalletScreen />);
    expect(withAccount.queryByTestId('payout-setup-card')).toBeNull();
    expect(withAccount.getByText('Move to my bank')).toBeTruthy();
    expect(withAccount.getByText('Tap Move to my bank. It arrives in 1–3 business days. No fee.')).toBeTruthy();

    mockEligibility = { loading: true, error: null, isFullyOnboarded: false, connectedAccountExists: null };
    expect(render(<WalletScreen />).queryByTestId('payout-setup-card')).toBeNull();
    mockEligibility = { loading: false, error: 'Could not reach the server.', isFullyOnboarded: false, connectedAccountExists: null };
    expect(render(<WalletScreen />).queryByTestId('payout-setup-card')).toBeNull();
  });

  it('moves "Add money" and cards to "Paying for jobs" for someone who has posted', () => {
    mockHelper = helperState({ hasPosted: true });
    const both = render(<WalletScreen />);
    expect(both.getByText('Paying for jobs')).toBeTruthy();
    expect(both.getByText('Add money')).toBeTruthy();
    expect(both.getByText('Add a card to pay with')).toBeTruthy();

    mockHelper = helperState({ heldJobs: [], helperActivity: false, hasPosted: true });
    const posterOnly = render(<WalletScreen />);
    expect(posterOnly.queryByTestId('wallet-ready-to-move')).toBeNull();
    expect(posterOnly.queryByTestId('payout-setup-card')).toBeNull();
    expect(posterOnly.getByText('In your wallet')).toBeTruthy();
  });

  // #1037 review: a slow or failed jobs read must never hide a poster's
  // "Add money" and cards.
  it('keeps "Paying for jobs" while the jobs read is still loading', () => {
    mockHelper = helperState({ heldJobs: [], helperActivity: null, hasPosted: null, loading: true });
    const ui = render(<WalletScreen />);
    expect(ui.getByTestId('wallet-add-money')).toBeTruthy();
    expect(ui.getByTestId('wallet-ready-to-move')).toBeTruthy();
  });

  it('says the jobs read failed, offers a retry, and keeps "Add money"', () => {
    const reload = jest.fn(async () => {});
    mockHelper = helperState({ heldJobs: [], helperActivity: null, hasPosted: null, error: "We couldn't load your jobs.", reload });
    const ui = render(<WalletScreen />);
    expect(ui.getByTestId('wallet-helper-error')).toBeTruthy();
    expect(ui.getAllByText("We couldn't load your jobs.").length).toBeGreaterThan(0);
    expect(ui.getByTestId('wallet-add-money')).toBeTruthy();
    fireEvent.press(ui.getByTestId('wallet-helper-retry'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('names the job and who paid in history', () => {
    mockTransactions = [
      {
        id: 't1',
        type: 'release',
        amount: 23.75,
        date: new Date(),
        details: { title: 'Payment for bounty b2f8c0e0-1111-4222-8333-444455556666', bounty_id: 'b0', status: 'completed' },
      },
    ];
    const screen = render(<WalletScreen />);
    expect(screen.getByTestId('wallet-history-title-t1').props.children).toBe('Paid for: Pick up my dry cleaning');
    expect(screen.getByText('Paid by Lee · Today')).toBeTruthy();
    expect(screen.getByText('+$23.75')).toBeTruthy();
    expect(allWords(screen)).not.toMatch(/b2f8c0e0/);
  });

  it('uses no jargon, in any state', () => {
    for (const elig of [
      { loading: false, error: null, isFullyOnboarded: false, connectedAccountExists: false },
      { loading: false, error: null, isFullyOnboarded: false, connectedAccountExists: true },
      { loading: false, error: null, isFullyOnboarded: true, connectedAccountExists: true },
    ]) {
      mockEligibility = elig;
      mockHelper = helperState({ hasPosted: true });
      mockTransactions = (['release', 'escrow', 'refund', 'deposit', 'withdrawal'] as const).map((type, i) => ({
        id: `t${i}`,
        type,
        amount: type === 'escrow' || type === 'withdrawal' ? -10 : 10,
        date: new Date(),
        details: { title: 'Escrow for bounty: Mow my lawn', status: 'pending' },
      }));
      expect(allWords(render(<WalletScreen />))).not.toMatch(JARGON);
    }
    // Empty history (staging helper 16 has none): this read "posting a
    // bounty" / "Browse Bounties" before.
    mockTransactions = [];
    const empty = allWords(render(<WalletScreen />));
    expect(empty).toContain('Nothing here yet');
    expect(empty).not.toMatch(JARGON);
    expect(empty).not.toMatch(/Bounties/);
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
