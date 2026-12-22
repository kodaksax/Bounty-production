/**
 * "No transactions yet" is a claim about someone's money. It must not be said
 * while the first read of the server is still running (even a silent one that
 * leaves `isLoading` false), and a failed read must say so instead.
 */
import { render } from '@testing-library/react-native';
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
  TransactionsListSkeleton: () => require('react').createElement('Text', null, 'SKELETON'),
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
let mockWalletState: Record<string, unknown> = {};
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({
    balance: 23.75,
    balanceSplit: mockSplit,
    transactions: [],
    refreshFromApi: mockRefresh,
    secureStoreAvailable: true,
    ...mockWalletState,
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
  const Empty = props.ListEmptyComponent;
  const empty = typeof Empty === 'function' ? React.createElement(Empty) : Empty;
  return React.createElement('View', { testID: 'flatlist' }, empty ?? null);
};


// eslint-disable-next-line import/first
import { WalletScreen } from '../../app/tabs/wallet-screen';

function text(tree: ReturnType<typeof render>): string {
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

beforeEach(() => {
  mockWalletState = {};
});

describe('Wallet transactions: loading, failed and empty are three different screens', () => {
  it('says nothing final while the first (silent) read is still running', () => {
    mockWalletState = { isLoading: false, syncFailed: false, awaitingFirstSync: true };
    const out = text(render(<WalletScreen />));
    expect(out).toContain('SKELETON');
    expect(out).not.toContain('No transactions yet');
  });

  it('says it could not load, not "none", when the read failed', () => {
    mockWalletState = { isLoading: false, syncFailed: true, awaitingFirstSync: false };
    const out = text(render(<WalletScreen />));
    expect(out).toContain("We couldn't load your transactions");
    expect(out).not.toContain('No transactions yet');
  });

  it('says "No transactions yet" once a read worked and found none', () => {
    mockWalletState = { isLoading: false, syncFailed: false, awaitingFirstSync: false };
    const out = text(render(<WalletScreen />));
    expect(out).toContain('No transactions yet');
    expect(out).not.toContain('SKELETON');
  });
});
