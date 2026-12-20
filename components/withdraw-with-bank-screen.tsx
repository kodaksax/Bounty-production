import { MaterialIcons } from '@expo/vector-icons';
import { type Href, useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuthContext } from '../hooks/use-auth-context';
import { useConnectEligibility } from '../hooks/use-connect-eligibility';
import { useEmailVerification } from '../hooks/use-email-verification';
import { usePayoutMethods } from '../hooks/use-payout-methods';
import { getBottomNavBaseClearance } from '../lib/constants/navigation';
import { API_BASE_URL } from '../lib/config/api';
import { analyticsService } from '../lib/services/analytics-service';
import { classifyPayoutFailure } from '../lib/utils/payout-analytics';
import { formatCurrency } from '../lib/utils';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { config } from '../lib/config';
import { useWallet } from '../lib/wallet-context';
import { InstantCashOutScreen } from './instant-cash-out-screen';
import { PayoutMethodsScreen } from './payout-methods-screen';
import { EmailVerificationBanner } from './ui/email-verification-banner';
import { WithdrawalConfirmSheet } from './ui/withdrawal-confirm-sheet';
import { WithdrawalResultScreen, type WithdrawalResultStatus } from './ui/withdrawal-result-screen';
import { WithdrawalVerifyingScreen } from './ui/withdrawal-verifying-screen';
import { WithdrawMethodSelect } from './withdraw-method-select';
import { WithdrawNowCard } from './withdraw-now-card';
import { describePayoutSetup, payoutSetupAmount, READY_TO_MOVE } from '../lib/wallet/helper-wallet';
import { KeyboardAwareScrollView, KeyboardAvoidingScreen } from './ui/keyboard-avoiding';
import { withAlpha } from '../lib/utils';
import { useTabInnerBack } from '../hooks/useTabInnerBack';
import { EMPTY_BALANCE_SPLIT, cashOutExplanation, withdrawableAfterProps } from '../lib/services/wallet-balance-split';

interface WithdrawWithBankScreenProps {
  onBack?: () => void;
  balance?: number;
  /**
   * What the Wallet shows as "On the way to you", in cents: money Bounty holds
   * for jobs the helper was hired for. Counted here too, so this screen never
   * says $0.00 on the way while a job's money is held.
   */
  onTheWayCents?: number;
}

interface WithdrawalResultData {
  /** 'verifying': sent, but the answer never arrived; it may have gone through. */
  status: WithdrawalResultStatus | 'verifying';
  transferId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof Error && /network/i.test(error.message));
}

const FAILED_WITHDRAWAL_STATUSES = new Set(['failed', 'canceled', 'cancelled']);

/** Error thrown inside performWithdraw; `definitive` means no money moved for this key. */
type WithdrawRequestError = Error & {
  code?: string;
  stripeAttempted?: boolean;
  pendingAmount?: number;
  duplicate?: boolean;
  definitive?: boolean;
  outcomeUnknown?: boolean;
};

export function WithdrawWithBankScreen({
  onBack,
  balance: propBalance,
  onTheWayCents = 0,
}: WithdrawWithBankScreenProps) {
  const [withdrawalAmount, setWithdrawalAmount] = useState<string>('');
  const [isOnboarding, setIsOnboarding] = useState(false);
  const [selectedBankAccount, setSelectedBankAccount] = useState<string>('');
  const [isOpeningDashboard, setIsOpeningDashboard] = useState(false);
  const [showInstantCashOut, setShowInstantCashOut] = useState(false);
  const [showPayoutMethods, setShowPayoutMethods] = useState(false);
  const [showConfirmSheet, setShowConfirmSheet] = useState(false);
  const [submittedAmount, setSubmittedAmount] = useState(0);
  const [submittedDestinationLabel, setSubmittedDestinationLabel] = useState('');
  const [withdrawalResult, setWithdrawalResult] = useState<WithdrawalResultData | null>(null);

  const { balance: walletBalance, refreshFromApi, transactions, balanceSplit } = useWallet();
  const { session } = useAuthContext();
  const { isEmailVerified, canWithdrawFunds, userEmail } = useEmailVerification();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();

  const balance = propBalance ?? walletBalance;

  // When the wallet reads its balance from Stripe, the legacy amount form and
  // its ledger-derived caps below are not just redundant but wrong — they cap
  // against a figure that no longer represents withdrawable money. Swap the
  // whole flow for the Connect-native card in that case.
  const isConnectNativeWithdrawal = config.features.walletBalanceSource === 'connect';

  const eligibility = useConnectEligibility();
  const payoutMethods = usePayoutMethods();
  const {
    bankAccounts,
    minWithdrawal,
    maxWithdrawal,
    availableBalance: serverAvailableBalance,
    canInstantCashOut,
    hasInstantEligibleCard,
    instantCashOutEnabled,
    isLoading: isLoadingAccounts,
  } = payoutMethods;
  const hasConnectedAccount = eligibility.isFullyOnboarded;
  // Two balances: only money earned from completed bounties can be cashed
  // out. The server's figure (GET /connect/bank-accounts) wins; until it
  // arrives use the wallet's own split, never the whole balance.
  const split = balanceSplit ?? EMPTY_BALANCE_SPLIT;
  const cashOut = serverAvailableBalance ?? split.cashOutAvailable;
  // Earned money held by an open dispute: earned, but not movable yet.
  const disputeHeld = Math.max(split.withdrawableBalance - cashOut, 0);
  const cashOutNote = cashOutExplanation(balance, cashOut);
  // Plain words for the payout account step (no "Stripe Connect", no
  // "onboarding"): the same card the Wallet shows.
  const setupCopy = describePayoutSetup(
    eligibility.connectedAccountExists === true,
    payoutSetupAmount(Math.round(balance * 100) + onTheWayCents)
  );
  const stripeNeedsMore =
    eligibility.connectedAccountExists === true &&
    (!!eligibility.disabledReason || eligibility.requirementsCurrentlyDue.length > 0);

  // Auto-select the default bank account (or the first one) whenever the
  // shared bank-account list changes — mirrors the old loadBankAccounts()
  // auto-select behavior.
  useEffect(() => {
    if (selectedBankAccount && bankAccounts.some(a => a.id === selectedBankAccount)) return;
    const defaultAccount = bankAccounts.find(a => a.default);
    if (defaultAccount) {
      setSelectedBankAccount(defaultAccount.id);
    } else if (bankAccounts.length > 0) {
      setSelectedBankAccount(bankAccounts[0].id);
    }
  }, [bankAccounts, selectedBankAccount]);

  // Tracks whether we need to refresh Connect status when this screen
  // regains focus (i.e. the user returns from the embedded onboarding screen).
  const needsRefreshOnFocusRef = useRef(false);

  // One idempotency key per withdrawal, tied to its amount and bank account
  // and kept until the server gives a definite answer: a retry or "Check
  // status" after a timeout sends the same key, so the server returns the
  // original transfer instead of creating a second one. Dropped after a
  // success or a definite failure, so the next withdrawal gets its own key
  // (reusing a failed one would only replay that failure).
  const withdrawAttemptRef = useRef<{ key: string; amount: number; destination: string } | null>(null);

  const parsedAmount = parseFloat(withdrawalAmount);
  const isWithdrawDisabled =
    !hasConnectedAccount ||
    !withdrawalAmount ||
    isNaN(parsedAmount) ||
    parsedAmount <= 0 ||
    (maxWithdrawal != null && parsedAmount > maxWithdrawal) ||
    bankAccounts.length === 0 ||
    !selectedBankAccount;

  // Refresh Connect status and payout methods when returning from the
  // embedded onboarding screen, then clear the loading indicator.
  useFocusEffect(
    useCallback(() => {
      if (needsRefreshOnFocusRef.current) {
        needsRefreshOnFocusRef.current = false;
        (async () => {
          try {
            await Promise.allSettled([
              eligibility.refresh(),
              payoutMethods.refresh(),
              refreshFromApi(),
            ]);
          } finally {
            setIsOnboarding(false);
          }
        })();
      }
    }, [eligibility.refresh, payoutMethods.refresh, refreshFromApi])
  );

  // Withdrawal history, segmented by status — sourced from the same
  // transactions list the Wallet tab already loads (GET /wallet/transactions
  // via useWallet().refreshFromApi()), not a separate fetch.
  const withdrawalHistory = useMemo(
    () => transactions.filter(tx => tx.type === 'withdrawal'),
    [transactions]
  );
  const statusOf = (tx: (typeof withdrawalHistory)[number]) =>
    (tx.details?.status ?? '').toLowerCase();
  const pendingWithdrawals = useMemo(
    () => withdrawalHistory.filter(tx => statusOf(tx) === 'pending'),
    [withdrawalHistory]
  );
  const failedWithdrawals = useMemo(
    () => withdrawalHistory.filter(tx => statusOf(tx) === 'failed'),
    [withdrawalHistory]
  );
  const completedWithdrawals = useMemo(
    () => withdrawalHistory.filter(tx => statusOf(tx) === 'completed').slice(0, 5),
    [withdrawalHistory]
  );

  const router = useRouter();

  const handleConnectOnboarding = () => {
    // Use the in-app embedded onboarding route so users never leave the app.
    // The embedded screen handles errors itself (including the platform-level
    // "not signed up for Connect" error) and refreshes status on exit.
    try {
      setIsOnboarding(true);
      needsRefreshOnFocusRef.current = true;
      router.push({
        pathname: '/wallet/connect/embedded-onboarding',
        params: {
          hasExistingAccount:
            eligibility.connectedAccountExists === null
              ? 'unknown'
              : eligibility.connectedAccountExists
                ? 'true'
                : 'false',
        },
      } as Href);
      // Status refresh and isOnboarding reset are handled by useFocusEffect
      // when this screen regains focus after the user returns.
    } catch (error: unknown) {
      console.error('[withdraw-with-bank] Failed to open embedded onboarding', error);
      needsRefreshOnFocusRef.current = false;
      Alert.alert(
        "Couldn't open setup",
        error instanceof Error
          ? error.message
          : 'Please try again.',
        [{ text: 'OK' }]
      );
      setIsOnboarding(false);
    }
  };

  const handleMaxWithdrawal = () => {
    setWithdrawalAmount(
      (maxWithdrawal != null ? Math.min(cashOut, maxWithdrawal) : cashOut).toFixed(2)
    );
  };

  const handleWithdraw = async () => {
    // Email verification gate
    if (!canWithdrawFunds) {
      Alert.alert(
        'Email Verification Required',
        'Please verify your email address before withdrawing funds.',
        [{ text: 'OK' }]
      );
      return;
    }

    const amount = parseFloat(withdrawalAmount);

    if (isNaN(amount) || amount <= 0) {
      Alert.alert('Invalid Amount', 'Please enter a valid withdrawal amount.');
      return;
    }

    if (amount < minWithdrawal) {
      Alert.alert('Minimum Withdrawal', `The minimum withdrawal amount is ${formatCurrency(minWithdrawal)}.`);
      return;
    }

    if (maxWithdrawal != null && amount > maxWithdrawal) {
      Alert.alert('Maximum Withdrawal', `The maximum withdrawal amount is ${formatCurrency(maxWithdrawal)} per transaction.`);
      return;
    }

    if (amount > cashOut) {
      Alert.alert(
        'More than you can cash out',
        `You can cash out up to ${formatCurrency(cashOut)}. Only money you earn from completed bounties can be cashed out.`
      );
      return;
    }

    // Check Connect account
    if (!hasConnectedAccount) {
      Alert.alert(
        setupCopy.title,
        `${setupCopy.time} ${setupCopy.who}`,
        [
          { text: setupCopy.button, onPress: handleConnectOnboarding },
          { text: 'Not now', style: 'cancel' },
        ]
      );
      return;
    }

    // Check bank account selection
    if (bankAccounts.length === 0) {
      Alert.alert('Bank Account Required', 'Please add a bank account to receive withdrawals.', [
        { text: 'Add Bank Account', onPress: handleOpenPayoutDashboard },
        { text: 'Cancel', style: 'cancel' },
      ]);
      return;
    }

    if (!selectedBankAccount) {
      Alert.alert('Select Bank Account', 'Please select a bank account for withdrawal.');
      return;
    }

    const selectedAccount = bankAccounts.find((account) => account.id === selectedBankAccount);
    const destination = selectedAccount?.bankName
      ? `${selectedAccount.bankName} account ending in ${selectedAccount.last4}`
      : `account ending in ${selectedAccount?.last4 ?? '****'}`;

    setSubmittedAmount(amount);
    setSubmittedDestinationLabel(destination);
    setShowConfirmSheet(true);
  };

  const performWithdraw = async (amount: number) => {
    setWithdrawalResult({ status: 'processing' });

    try {
      if (!session?.access_token) {
        throw new Error('Not authenticated. Please sign in again.');
      }

      const previous = withdrawAttemptRef.current;
      const attempt =
        previous && previous.amount === amount && previous.destination === selectedBankAccount
          ? previous
          : {
              key: `withdraw_${session?.user?.id ?? 'u'}_${Date.now()}`,
              amount,
              destination: selectedBankAccount,
            };
      withdrawAttemptRef.current = attempt;
      const idempotencyKey = attempt.key;

      // Funnel: payout initiated. Tracked before the network call so we can
      // also measure failure/abandonment rates. Fire-and-forget — analytics
      // must never add latency to the payout request itself.
      void analyticsService
        .trackEvent('payout_initiated', {
          amount,
          currency: 'usd',
          method: 'stripe_connect_bank',
        })
        .catch(() => {
          /* analytics is best-effort */
        });

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20000);
      let response: Response;
      try {
        response = await fetch(`${API_BASE_URL}/connect/transfer`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            amount,
            currency: 'usd',
            idempotencyKey,
            // The server makes this account the actual Stripe payout
            // destination (promoting it to default_for_currency if it
            // isn't already) before creating the transfer — see
            // resolveWithdrawalDestination() in supabase/functions/connect.
            bankAccountId: selectedBankAccount,
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const serverCode = typeof errorData.code === 'string' ? errorData.code : undefined;
        // The server's sentence only with its code (its own written answers);
        // a gateway or proxy error page gets plain copy instead.
        const requestError: WithdrawRequestError = new Error(
          serverCode && typeof errorData.error === 'string'
            ? errorData.error
            : "We couldn't start this withdrawal. Please try again."
        );
        requestError.code = serverCode;
        requestError.stripeAttempted = errorData.stripeAttempted === true;
        requestError.pendingAmount =
          typeof errorData.pendingAmount === 'number' ? errorData.pendingAmount : undefined;
        // 4xx: the server refused it, nothing moved. A 5xx with no code is a
        // gateway error: the request may have been handled.
        requestError.definitive = response.status < 500;
        requestError.outcomeUnknown = response.status >= 500 && !serverCode;
        throw requestError;
      }

      const successData = await response.json().catch(() => null);
      if (!successData) {
        // A 2xx whose body could not be read: it most likely went through.
        const unreadable: WithdrawRequestError = new Error('Withdrawal response could not be read');
        unreadable.outcomeUnknown = true;
        throw unreadable;
      }
      const transferId =
        typeof successData?.transferId === 'string' || successData?.transferId == null
          ? successData.transferId
          : null;
      const payoutStatus =
        typeof successData?.status === 'string' ? successData.status.toLowerCase() : null;

      if (payoutStatus && FAILED_WITHDRAWAL_STATUSES.has(payoutStatus)) {
        const replayError: WithdrawRequestError = new Error(
          'We could not confirm whether this withdrawal completed. Check your withdrawal history before trying again.'
        );
        replayError.code = 'transfer_failed';
        replayError.stripeAttempted = true;
        // The server's idempotent replay of an already-failed row: no new
        // Stripe call was made, so analytics must not count a second failure.
        replayError.duplicate = successData?.duplicate === true;
        // The transfer for this key failed: a retry needs a new key.
        replayError.definitive = true;
        throw replayError;
      }

      // Rotate the idempotency key so the next withdrawal gets a fresh key.
      withdrawAttemptRef.current = null;

      // Refresh wallet balance from the server -- the withdrawal itself was a
      // direct fetch() to /connect/transfer, not a wallet-context mutation, so
      // the local SecureStore-cached balance was never updated. `refresh()`
      // only re-reads that stale local cache; refreshFromApi() is the one
      // that actually re-fetches the post-withdrawal balance. A failed
      // refresh does not undo the withdrawal, so it must not show as one.
      try {
        await refreshFromApi(session?.access_token);
        await payoutMethods.refresh();
      } catch (refreshError) {
        console.warn('[withdraw-with-bank] refresh after withdrawal failed', refreshError);
      }

      // Funnel: Stripe accepted the transfer. Final bank settlement is async.
      // Fire-and-forget — see the payout_initiated tracking above.
      void withdrawableAfterProps()
        .then(after =>
          analyticsService.trackEvent('payout_success', {
            amount,
            currency: 'usd',
            method: 'stripe_connect_bank',
            transferId: transferId ? String(transferId) : undefined,
            ...after,
          })
        )
        .catch(() => {
          /* analytics is best-effort */
        });

      setWithdrawalResult({ status: 'success', transferId: transferId ?? null });
    } catch (error: any) {
      console.error('Withdrawal error:', error);
      // error.code is already normalized to string | undefined at the throw
      // site above, so classification never sees a stray non-string value.
      const eventName = classifyPayoutFailure({
        code: error?.code,
        stripeAttempted: error?.stripeAttempted,
        duplicate: error?.duplicate,
      });
      void withdrawableAfterProps()
        .then(after =>
          analyticsService.trackEvent(eventName, {
            amount,
            currency: 'usd',
            method: 'stripe_connect_bank',
            code: error?.code ?? 'unknown',
            stripeAttempted: error?.stripeAttempted === true,
            duplicate: error?.duplicate === true,
            ...(typeof error?.pendingAmount === 'number' ? { pendingAmount: error.pendingAmount } : {}),
            reason: error?.message ? String(error.message).slice(0, 200) : 'unknown',
            ...after,
          })
        )
        .catch(() => {
          /* analytics is best-effort */
        });
      // A definite failure closes this attempt; the next one gets a new key.
      if (error?.definitive === true) withdrawAttemptRef.current = null;
      if (error?.name === 'AbortError' || isNetworkError(error) || error?.outcomeUnknown === true) {
        // Sent, but no answer: it may have gone through. Not "Withdrawal
        // Failed", and the key is kept so checking can't send it twice.
        setWithdrawalResult({ status: 'verifying' });
      } else {
        setWithdrawalResult({
          status: 'failure',
          errorCode: error?.code,
          errorMessage: error?.message || 'Failed to process withdrawal. Please try again.',
        });
      }
    }
  };

  // Adding, removing, and setting a default bank account/debit card can only
  // happen in Stripe's own hosted Express Dashboard — these Connect accounts
  // have controller.requirement_collection === "stripe", so the platform
  // cannot write external accounts via API. See use-payout-methods.tsx.
  const handleOpenPayoutDashboard = async () => {
    console.log('[withdraw-with-bank-screen] Manage Payout Methods button pressed');
    if (isOpeningDashboard) return;
    setIsOpeningDashboard(true);
    try {
      const result = await payoutMethods.openPayoutDashboard();
      if (!result.ok) {
        console.error('[withdraw-with-bank-screen] openPayoutDashboard failed', result.error);
        Alert.alert("Something went wrong", result.error);
      } else {
        // payoutMethods.openPayoutDashboard() already refreshed cards/bank
        // accounts/instant balance; also refresh Connect eligibility
        // (payouts_enabled/charges_enabled/requirements) since identity
        // verification can also be completed inside the same Stripe
        // Dashboard visit, and that state was previously only re-checked on
        // screen mount — never after returning from the dashboard.
        console.log('[withdraw-with-bank-screen] refreshing Connect eligibility after dashboard return');
        await eligibility.refresh();
      }
    } finally {
      setIsOpeningDashboard(false);
    }
  };

  const closePayoutMethods = () => {
    setShowPayoutMethods(false);
    eligibility.refresh();
  };
  const closeResult = () => {
    const wasSuccess = withdrawalResult?.status === 'success';
    setWithdrawalResult(null);
    if (wasSuccess) {
      setWithdrawalAmount('');
      onBack?.();
    }
  };
  // Android back does what each one's own button does.
  useTabInnerBack('wallet', () => setShowInstantCashOut(false), showInstantCashOut);
  useTabInnerBack('wallet', closePayoutMethods, showPayoutMethods);
  useTabInnerBack('wallet', closeResult, !!withdrawalResult);

  if (showInstantCashOut) {
    return (
      <InstantCashOutScreen
        balance={balance}
        onBack={() => setShowInstantCashOut(false)}
        onComplete={() => payoutMethods.refresh()}
        eligibility={eligibility}
        payoutMethods={payoutMethods}
      />
    );
  }

  if (showPayoutMethods) {
    return (
      <PayoutMethodsScreen
        onBack={closePayoutMethods}
        payoutMethods={payoutMethods}
        eligibility={eligibility}
      />
    );
  }

  if (withdrawalResult?.status === 'verifying') {
    return (
      <WithdrawalVerifyingScreen
        method="standard"
        amount={submittedAmount}
        destinationLabel={submittedDestinationLabel}
        onCheckStatus={() => performWithdraw(submittedAmount)}
        onDismiss={closeResult}
      />
    );
  }

  if (withdrawalResult) {
    return (
      <WithdrawalResultScreen
        status={withdrawalResult.status}
        method="standard"
        amount={submittedAmount}
        destinationLabel={submittedDestinationLabel}
        estimatedArrival="1-3 business days"
        transferId={withdrawalResult.transferId}
        errorCode={withdrawalResult.errorCode}
        errorMessage={withdrawalResult.errorMessage}
        onDismiss={closeResult}
        onRetry={
          withdrawalResult.status === 'failure' ? () => performWithdraw(submittedAmount) : undefined
        }
        onManagePayoutMethods={
          withdrawalResult.status === 'failure' ? handleOpenPayoutDashboard : undefined
        }
      />
    );
  }

  return (
    <View style={s.container}>
      {/* Email Verification Banner */}
      {!isEmailVerified && <EmailVerificationBanner email={userEmail} />}

      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity
          onPress={onBack}
          style={s.backButton}
          accessibilityLabel="Go back"
          accessibilityRole="button"
        >
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Move to my bank</Text>
        <View style={{ width: 40 }} />
      </View>

      <KeyboardAvoidingScreen style={s.body}>
        <KeyboardAwareScrollView contentContainerStyle={s.content}>
          {/* Connect-native withdrawal (Phase 5). When the balance source is
              Stripe, this card is the whole withdrawal flow: it shows the real
              withdrawable amount and pays it out directly, with no dependency on
              the ledger figures rendered below. The legacy balance card and
              amount form stay mounted only while the flag is off. */}
          {isConnectNativeWithdrawal ? (
            <WithdrawNowCard onWithdrawComplete={onBack} />
          ) : (
          <>
        {/* Balance Display */}
        <View style={s.balanceCard}>
          <Text style={s.balanceLabel}>In your wallet</Text>
          <Text style={s.balanceAmount}>{formatCurrency(balance)}</Text>
          <View style={s.breakdownRow}>
            <View style={s.breakdownItem}>
              <Text style={s.breakdownLabel}>{READY_TO_MOVE.label}</Text>
              <Text style={s.breakdownValue}>
                {formatCurrency(cashOut)}
              </Text>
            </View>
            <View style={s.breakdownDivider} />
            <View style={s.breakdownItem}>
              <Text style={s.breakdownLabel}>On the way to you</Text>
              <Text style={s.breakdownValue}>
                {formatCurrency(onTheWayCents / 100 + disputeHeld)}
              </Text>
            </View>
          </View>
          {cashOutNote ? (
            <Text style={s.cashOutNote} testID="withdraw-cash-out-note">
              {cashOutNote}
            </Text>
          ) : null}
        </View>

        {/* Standard vs Instant chooser — always visible once a payout
            account exists, so Instant is a real advertised choice rather
            than a card that silently disappears when ineligible. Picking
            Instant opens the dedicated Instant Cash Out screen; picking
            Standard is a no-op (this screen already is the standard flow). */}
        {hasConnectedAccount && (
          <WithdrawMethodSelect
            selected="standard"
            onSelect={method => {
              if (method === 'instant') setShowInstantCashOut(true);
            }}
            instantEligible={canInstantCashOut}
            instantIneligibleReason={
              !instantCashOutEnabled
                ? 'Instant Cash Out is not available right now'
                : !hasInstantEligibleCard
                  ? 'Add a debit card to unlock'
                  : undefined
            }
            onAddDebitCard={handleOpenPayoutDashboard}
          />
        )}

        <TouchableOpacity
          onPress={() => setShowPayoutMethods(true)}
          style={s.manageMethodsLink}
          accessibilityRole="button"
          accessibilityLabel="Your bank and debit cards"
        >
          <MaterialIcons name="settings" size={16} color={theme.primary} />
          <Text style={s.manageMethodsLinkText}>Your bank and debit cards</Text>
        </TouchableOpacity>

        {/* Connect Status — surfaced first since it blocks withdrawal entirely.
            When an account already exists but payouts are disabled (KYC/
            requirements issue rather than "never onboarded"), show Stripe's
            own reason instead of the generic onboarding prompt. */}
        {!hasConnectedAccount && (
          <View style={s.warningCard}>
            <MaterialIcons name="warning" size={24} color={theme.warningText} />
            <View style={{ flex: 1, marginLeft: 12 }}>
              <Text style={s.warningTitle}>
                {stripeNeedsMore ? 'Stripe needs a few more details' : setupCopy.title}
              </Text>
              <Text style={s.warningText}>
                {stripeNeedsMore
                  ? "Stripe can't send your money until you add them. It usually takes a few minutes."
                  : `${setupCopy.time} ${setupCopy.needs} ${setupCopy.who}`}
              </Text>
              <TouchableOpacity
                onPress={handleConnectOnboarding}
                style={s.warningButton}
                disabled={isOnboarding}
                accessibilityLabel={setupCopy.button}
                accessibilityRole="button"
                accessibilityState={{ disabled: isOnboarding }}
              >
                {isOnboarding ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={s.warningButtonText}>{setupCopy.button}</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Bank Accounts Section */}
        <View style={s.section}>
          <View style={s.sectionHeader}>
            <Text style={s.sectionTitle}>Bank Accounts</Text>
            <TouchableOpacity
              onPress={handleOpenPayoutDashboard}
              disabled={isOpeningDashboard}
              style={s.addButton}
              accessibilityLabel="Add bank account"
              accessibilityRole="button"
            >
              <MaterialIcons name="add" size={18} color={theme.primary} />
              <Text style={s.addButtonText}>Add</Text>
            </TouchableOpacity>
          </View>

          {isLoadingAccounts ? (
            <ActivityIndicator size="small" color={theme.primaryLight} style={{ marginVertical: 8 }} />
          ) : bankAccounts.length === 0 ? (
            <TouchableOpacity
              style={s.emptyState}
              onPress={handleOpenPayoutDashboard}
              accessibilityLabel="Add your first bank account"
              accessibilityRole="button"
            >
              <MaterialIcons name="account-balance" size={20} color={theme.textDisabled} />
              <Text style={s.emptyStateText}>No bank accounts added — tap Add to get started</Text>
            </TouchableOpacity>
          ) : (
            bankAccounts.map(account => (
              <TouchableOpacity
                key={account.id}
                style={[
                  s.bankAccountCard,
                  selectedBankAccount === account.id && s.bankAccountCardSelected,
                ]}
                onPress={() => setSelectedBankAccount(account.id)}
                accessibilityLabel={`${account.bankName || 'Bank Account'} ending in ${account.last4}, ${account.accountType}, status ${account.status}${account.default ? ', default account' : ''}${selectedBankAccount === account.id ? ', selected' : ''}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: selectedBankAccount === account.id }}
              >
                <View style={s.radioButton}>
                  {selectedBankAccount === account.id ? (
                    <MaterialIcons name="radio-button-checked" size={24} color={theme.primaryLight} />
                  ) : (
                    <MaterialIcons
                      name="radio-button-unchecked"
                      size={24}
                      color={theme.textDisabled}
                    />
                  )}
                </View>
                <View style={s.bankAccountInfo}>
                  <View style={s.bankAccountHeader}>
                    <Text style={s.bankAccountName}>{account.bankName || 'Bank Account'}</Text>
                    {account.default && (
                      <View style={s.defaultBadge}>
                        <Text style={s.defaultBadgeText}>Default</Text>
                      </View>
                    )}
                  </View>
                  <Text style={s.bankAccountDetails}>
                    {account.accountType
                      ? account.accountType.charAt(0).toUpperCase() + account.accountType.slice(1)
                      : ''}{' '}
                    ••••{account.last4}
                  </Text>
                  <Text style={s.bankAccountStatus}>Status: {account.status}</Text>
                </View>
              </TouchableOpacity>
            ))
          )}
        </View>

        {/* Amount Input */}
        <View style={s.section}>
          <Text style={s.sectionTitle}>How much</Text>
          <View style={s.amountInputContainer}>
            <Text style={s.currencySymbol}>$</Text>
            <TextInput
              style={s.amountInput}
              value={withdrawalAmount}
              onChangeText={setWithdrawalAmount}
              placeholder="0.00"
              placeholderTextColor={theme.textDisabled}
              keyboardType="decimal-pad"
              accessibilityLabel="How much to move"
              accessibilityHint="Enter the amount to move to your bank"
            />
          </View>
          <Text style={s.limitsHint}>
            Min {formatCurrency(minWithdrawal)}
            {maxWithdrawal != null ? ` · Max ${formatCurrency(maxWithdrawal)}` : ''}
          </Text>
          <View style={s.quickAmounts}>
            <TouchableOpacity
              style={s.quickAmountButton}
              onPress={() => setWithdrawalAmount((cashOut * 0.25).toFixed(2))}
              accessibilityLabel="Withdraw 25% of balance"
              accessibilityRole="button"
            >
              <Text style={s.quickAmountText}>25%</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={s.quickAmountButton}
              onPress={() => setWithdrawalAmount((cashOut * 0.5).toFixed(2))}
              accessibilityLabel="Withdraw 50% of balance"
              accessibilityRole="button"
            >
              <Text style={s.quickAmountText}>50%</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={s.quickAmountButton}
              onPress={() => setWithdrawalAmount((cashOut * 0.75).toFixed(2))}
              accessibilityLabel="Withdraw 75% of balance"
              accessibilityRole="button"
            >
              <Text style={s.quickAmountText}>75%</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={s.quickAmountButton}
              onPress={handleMaxWithdrawal}
              accessibilityLabel="Withdraw maximum balance"
              accessibilityRole="button"
            >
              <Text style={s.quickAmountText}>Max</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Info Card */}
        <View style={s.infoCard}>
          <MaterialIcons name="info-outline" size={20} color={theme.primary} />
          <Text style={s.infoText}>
            {READY_TO_MOVE.arrival} The bank you pick here is where your money goes from now on.
          </Text>
        </View>

        {/* Withdrawal History — segmented by status, sourced from the same
            transactions list the Wallet tab loads (no separate fetch). */}
        {(pendingWithdrawals.length > 0 || failedWithdrawals.length > 0 || completedWithdrawals.length > 0) && (
          <View style={s.section}>
            <Text style={s.sectionTitle}>Moved to your bank</Text>

            {pendingWithdrawals.length > 0 && (
              <View style={{ marginBottom: 12 }}>
                <Text style={s.historyGroupLabel}>Sending to your bank</Text>
                {pendingWithdrawals.map(tx => (
                  <View key={tx.id} style={s.historyRow}>
                    <MaterialIcons name="hourglass-empty" size={18} color={theme.warningText} />
                    <Text style={s.historyAmount}>{formatCurrency(Math.abs(tx.amount))}</Text>
                    <Text style={s.historyDate}>{tx.date.toLocaleDateString()}</Text>
                  </View>
                ))}
              </View>
            )}

            {failedWithdrawals.length > 0 && (
              <View style={{ marginBottom: 12 }}>
                <Text style={s.historyGroupLabel}>{"Didn't go through"}</Text>
                {failedWithdrawals.map(tx => (
                  <View key={tx.id} style={s.historyRow}>
                    <MaterialIcons name="error-outline" size={18} color={theme.errorText} />
                    <Text style={s.historyAmount}>{formatCurrency(Math.abs(tx.amount))}</Text>
                    <Text style={s.historyDate}>{tx.date.toLocaleDateString()}</Text>
                  </View>
                ))}
              </View>
            )}

            {completedWithdrawals.length > 0 && (
              <View>
                <Text style={s.historyGroupLabel}>Arrived</Text>
                {completedWithdrawals.map(tx => (
                  <View key={tx.id} style={s.historyRow}>
                    <MaterialIcons name="check-circle-outline" size={18} color={theme.primaryLight} />
                    <Text style={s.historyAmount}>{formatCurrency(Math.abs(tx.amount))}</Text>
                    <Text style={s.historyDate}>{tx.date.toLocaleDateString()}</Text>
                  </View>
                ))}
              </View>
            )}
          </View>
        )}
          </>
          )}
        </KeyboardAwareScrollView>

        {/* Withdraw Button — the Connect-native card owns its own action, so
            this legacy footer is suppressed to avoid two competing withdraw
            buttons driving two different balance sources. */}
        {!isConnectNativeWithdrawal && (
        <View style={[s.footer, { paddingBottom: getBottomNavBaseClearance(insets.bottom, 16) }]}>
          <TouchableOpacity
            onPress={handleWithdraw}
            disabled={isWithdrawDisabled}
            style={[s.withdrawButton, isWithdrawDisabled && s.withdrawButtonDisabled]}
            accessibilityLabel={
              withdrawalAmount
                ? `Move ${formatCurrency(parseFloat(withdrawalAmount))} to my bank`
                : 'Move to my bank'
            }
            accessibilityRole="button"
            accessibilityState={{ disabled: isWithdrawDisabled }}
          >
            <Text style={s.withdrawButtonText}>
              {withdrawalAmount ? `Move ${formatCurrency(parseFloat(withdrawalAmount))} to my bank` : READY_TO_MOVE.button}
            </Text>
          </TouchableOpacity>
        </View>
        )}
      </KeyboardAvoidingScreen>

      <WithdrawalConfirmSheet
        visible={showConfirmSheet}
        method="standard"
        amount={submittedAmount}
        destinationLabel={submittedDestinationLabel}
        estimatedArrival="1-3 business days"
        isSubmitting={false}
        onConfirm={() => {
          setShowConfirmSheet(false);
          performWithdraw(submittedAmount);
        }}
        onCancel={() => setShowConfirmSheet(false)}
      />
    </View>
  );
}

function makeStyles(t: AppTheme) { return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: t.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  backButton: {
    padding: 8,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: t.text,
  },
  body: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  balanceCard: {
    backgroundColor: t.surface,
    borderRadius: 16,
    padding: 14,
    marginBottom: 12,
    alignItems: 'center',
  },
  balanceLabel: {
    fontSize: 13,
    color: t.textSecondary,
    marginBottom: 2,
  },
  balanceAmount: {
    fontSize: 28,
    fontWeight: 'bold',
    color: t.text,
  },
  breakdownRow: {
    flexDirection: 'row',
    marginTop: 10,
    alignItems: 'center',
  },
  breakdownItem: {
    flex: 1,
    alignItems: 'center',
  },
  breakdownDivider: {
    width: StyleSheet.hairlineWidth,
    height: 28,
    backgroundColor: t.textDisabled,
    opacity: 0.4,
  },
  breakdownLabel: {
    fontSize: 12,
    color: t.textSecondary,
    marginBottom: 2,
  },
  breakdownValue: {
    fontSize: 15,
    fontWeight: '600',
    color: t.text,
  },
  cashOutNote: {
    marginTop: 12,
    fontSize: 13,
    lineHeight: 18,
    color: t.textSecondary,
    textAlign: 'center',
  },
  manageMethodsLink: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    marginBottom: 16,
    gap: 6,
  },
  manageMethodsLinkText: {
    fontSize: 13,
    fontWeight: '600',
    color: t.primaryLight,
  },
  historyGroupLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: t.textSecondary,
    marginBottom: 6,
    textTransform: 'uppercase',
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
  },
  historyAmount: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    color: t.text,
  },
  historyDate: {
    fontSize: 12,
    color: t.textDisabled,
  },
  section: {
    marginBottom: 12,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: t.text,
  },
  addButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.surfaceSecondary,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  addButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: t.primaryLight,
    marginLeft: 4,
  },
  amountInputContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.surfaceSecondary,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    marginBottom: 8,
  },
  currencySymbol: {
    fontSize: 20,
    fontWeight: '600',
    color: t.text,
    marginRight: 8,
  },
  amountInput: {
    flex: 1,
    fontSize: 20,
    fontWeight: '600',
    color: t.text,
  },
  limitsHint: {
    fontSize: 12,
    color: t.textSecondary,
    marginBottom: 12,
  },
  quickAmounts: {
    flexDirection: 'row',
    gap: 8,
  },
  quickAmountButton: {
    flex: 1,
    backgroundColor: t.surfaceSecondary,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
  },
  quickAmountText: {
    fontSize: 14,
    fontWeight: '600',
    color: t.text,
  },
  bankAccountCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
    marginBottom: 8,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  bankAccountCardSelected: {
    borderColor: t.primary,
    backgroundColor: t.surface,
  },
  radioButton: {
    marginRight: 12,
  },
  bankAccountInfo: {
    flex: 1,
  },
  bankAccountHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 4,
  },
  bankAccountName: {
    fontSize: 16,
    fontWeight: '600',
    color: t.text,
    marginRight: 8,
  },
  defaultBadge: {
    backgroundColor: t.primary,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
  },
  defaultBadgeText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#fff',
  },
  bankAccountDetails: {
    fontSize: 14,
    color: t.textSecondary,
    marginBottom: 2,
  },
  bankAccountStatus: {
    fontSize: 12,
    color: t.textDisabled,
  },
  removeButton: {
    padding: 8,
  },
  emptyState: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: t.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
  },
  emptyStateText: {
    flex: 1,
    fontSize: 13,
    color: t.textSecondary,
  },
  warningCard: {
    flexDirection: 'row',
    backgroundColor: withAlpha(t.warning, 0.2),
    borderRadius: 12,
    padding: 12,
    marginBottom: 12,
  },
  warningTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: t.warningText,
    marginBottom: 2,
  },
  warningText: {
    fontSize: 13,
    color: t.textSecondary,
    marginBottom: 8,
  },
  warningButton: {
    backgroundColor: t.warning,
    paddingHorizontal: 14,
    paddingVertical: 6,
    minHeight: 48,
    justifyContent: 'center',
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  warningButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#000',
  },
  infoCard: {
    flexDirection: 'row',
    backgroundColor: t.surface,
    borderRadius: 12,
    padding: 12,
    marginBottom: 24,
  },
  infoText: {
    flex: 1,
    fontSize: 13,
    color: t.textSecondary,
    marginLeft: 8,
    lineHeight: 18,
  },
  footer: {
    padding: 16,
  },
  withdrawButton: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: t.primary,
    borderRadius: 12,
    paddingVertical: 16,
    shadowColor: t.primary,
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },

  withdrawButtonDisabled: {
    opacity: 0.5,
  },
  withdrawButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#ffffff',
  },
}); }
