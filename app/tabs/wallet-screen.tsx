"use client"


import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { format } from 'date-fns';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AddMoneyScreen } from "../../components/add-money-screen";
import { ConnectionStatus } from "../../components/connection-status";
import { PaymentMethodsModal } from "../../components/payment-methods-modal";
import { withReplayMask } from "../../components/replay-mask";
import { TransactionHistoryScreen } from "../../components/transaction-history-screen";
import { BrandingLogo } from "../../components/ui/branding-logo";
import { EmptyState } from "../../components/ui/empty-state";
import { PayoutFailedBanner } from "../../components/ui/PayoutFailedBanner";
import { Skeleton } from "../../components/ui/skeleton";
import { PaymentMethodSkeleton, TransactionsListSkeleton } from "../../components/ui/skeleton-loaders";
import { TrustSafetyNotice } from "../../components/ui/trust-safety-notice";
import { WithdrawWithBankScreen } from "../../components/withdraw-with-bank-screen";
import { useAuthContext } from '../../hooks/use-auth-context';
import { useHelperWallet } from '../../hooks/use-helper-wallet';
import { useWalletBalanceDisplay } from '../../hooks/use-wallet-balance-display';
import { useForegroundRefresh } from '../../hooks/useForegroundRefresh';
import { useRefreshOnReturn } from '../../hooks/useRouteFocus';
import { HEADER_LAYOUT, SIZING, SPACING, TYPOGRAPHY } from '../../lib/constants/accessibility';
import { useHapticFeedback } from '../../lib/haptic-feedback';
import { StripePaymentMethod, stripeService } from '../../lib/services/stripe-service';
import { useStripe } from '../../lib/stripe-context';
import { trustSafetyStrings } from '../../lib/strings/trust-safety';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { bountyAppTabPath } from '../../lib/navigation/bounty-app-tab';
import { requestComposer } from '../../lib/navigation/composer-request';
import { formatCurrency, formatCurrencyCents } from '../../lib/utils';
import { describeOnTheWay, titleFromDescription } from '../../lib/wallet/helper-wallet';
import { useWallet, type WalletTransactionRecord } from '../../lib/wallet-context';
import { useTabInnerBack } from '../../hooks/useTabInnerBack';
import {
  EMPTY_BALANCE_SPLIT,
  WALLET_COPY,
  describeRefundToCard,
  refundUnspentToCard,
  RefundToCardError,
} from '../../lib/services/wallet-balance-split';


interface WalletScreenProps {
  onBack?: () => void
}

// A row's title, or nothing when the server's text is only an id ("Payment
// for bounty b2f8c0e0-…", E2E-18): the row then reads "Received", never a raw id.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
function transactionTitle(tx: WalletTransactionRecord): string | null {
  const description = tx.details.title?.trim();
  const title = titleFromDescription(description) ?? description;
  if (!title || UUID_RE.test(title)) return null;
  return title;
}

// Pure function of its argument — hoisted out of the component so the
// transaction FlatList's renderItem (below) doesn't need to recreate it (and
// isn't forced to list it as a render-time dependency) on every render.
function getTransactionLabel(tx: WalletTransactionRecord): string {
  const title = transactionTitle(tx);
  switch (tx.type) {
    case 'deposit':
      return `Deposit${tx.details.method ? ` via ${tx.details.method}` : ''}`;
    case 'withdrawal':
      return `Withdrawal${tx.details.method ? ` to ${tx.details.method}` : ''}`;
    case 'bounty_posted':
      return `Posted${title ? ` · ${title}` : ''}`;
    case 'bounty_completed':
      return `Completed${title ? ` · ${title}` : ''}`;
    case 'bounty_received':
      return `Received${title ? ` · ${title}` : ''}`;
    case 'escrow':
      return `Escrow${title ? ` · ${title}` : ''}`;
    case 'release':
      return `Released${title ? ` · ${title}` : ''}`;
    case 'refund':
      return `Refund${title ? ` · ${title}` : ''}`;
    case 'platform_fee':
      return `Bounty's fee${title ? ` · ${title}` : ''}`;
    default:
      return 'Transaction';
  }
}

// Direction icon glyph per transaction type — hoisted for the same reason as
// getTransactionLabel above.
function getTransactionIconName(tx: WalletTransactionRecord): keyof typeof MaterialIcons.glyphMap {
  switch (tx.type) {
    case 'deposit':
      return 'arrow-downward';
    case 'withdrawal':
      return 'arrow-upward';
    case 'bounty_posted':
      return 'gps-fixed';
    case 'bounty_completed':
      return 'check-circle';
    case 'bounty_received':
      return 'arrow-downward';
    case 'escrow':
      return 'lock';
    case 'release':
      return 'lock-open';
    case 'refund':
      return 'refresh';
    default:
      return 'receipt-long';
  }
}

export function WalletScreen({ onBack }: WalletScreenProps = {}) {
  const [showWithdraw, setShowWithdraw] = useState(false)
  const [showAddMoney, setShowAddMoney] = useState(false)
  const [showPaymentMethods, setShowPaymentMethods] = useState(false)
  const [showTransactionHistory, setShowTransactionHistory] = useState(false)
  const { balance, transactions, isLoading: walletLoading, syncFailed, awaitingFirstSync, refreshFromApi, balanceSplit } = useWallet();
  const split = balanceSplit ?? EMPTY_BALANCE_SPLIT;
  // "Return unspent money to my card": confirm inline (Alert is a no-op on web).
  const [refundStep, setRefundStep] = useState<'idle' | 'confirm' | 'working'>('idle');
  const [refundMessage, setRefundMessage] = useState<string | null>(null);
  // The one authoritative balance path — see hooks/use-wallet-balance-display.
  // Never read useWallet().balance for display; it is the legacy ledger figure
  // and does not reflect Phase 2 earnings held in the Connect account.
  const balanceDisplay = useWalletBalanceDisplay();
  const { paymentMethods, isLoading: stripeLoading, error: stripeError, loadPaymentMethods } = useStripe();
  const { triggerHaptic } = useHapticFeedback();
  const { session } = useAuthContext();
  const router = useRouter();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const [refreshing, setRefreshing] = useState(false);

  const hasValidSession = !!(session?.access_token && session?.user?.id &&
    session.user.id !== '00000000-0000-0000-0000-000000000001');
  const accessToken = session?.access_token;

  // Not shown here: the Withdraw screen's "On the way to you" counts the
  // helper's held jobs, not the ledger-only $0.00 (Whole-Job rerun).
  const helper = useHelperWallet(hasValidSession ? session?.user?.id : null, transactions);
  const onTheWayCents = useMemo(() => describeOnTheWay(helper.heldJobs)?.netCents ?? 0, [helper.heldJobs]);
  const reloadHelper = helper.reload;

  // #1211: when nothing can be cashed out, Withdraw steps back to the outline
  // style so it doesn't read as the next thing to do. It stays tappable: the
  // Withdraw screen explains why. Unknown (loading, failed, split not read
  // yet) keeps the filled button rather than guessing $0.
  const nothingToCashOut =
    !balanceDisplay.isLoading &&
    !balanceDisplay.error &&
    (balanceDisplay.source === 'ledger'
      ? balanceSplit != null && split.cashOutAvailable <= 0
      : balanceDisplay.amountCents <= 0);
  const quietActionColor = theme.primaryLight; // the theme's text green, AA in both modes

  const refreshBalance = balanceDisplay.refresh;

  // Refresh wallet data from API when user is authenticated. The transaction
  // list still comes from the wallet ledger; the balance comes from
  // balanceDisplay, which is authoritative and may be Stripe-backed.
  useEffect(() => {
    if (hasValidSession) {
      // Silent so it doesn't flash the balance skeleton, and keyed on the
      // stable access-token string rather than the whole `session` object —
      // the object's identity churns on every token refresh / re-render, which
      // was re-firing this refresh (and the flash) repeatedly. Coalesce: if the
      // provider's startup sync is already fetching with this token, join it.
      refreshFromApi(accessToken, { silent: true, coalesce: true });
    }
  }, [accessToken, hasValidSession, refreshFromApi]);

  // Safety net alongside the realtime balance subscription in WalletProvider:
  // re-sync if the app was backgrounded long enough that a realtime event
  // could plausibly have been missed (e.g. socket dropped while backgrounded).
  //
  // This matters more on the Stripe-backed path: the Realtime subscription
  // watches profiles, which Phase 2 transfers never touch, so it never fires
  // for Connect-held funds. Foreground + focus + pull-to-refresh are the real
  // refresh triggers there.
  const resync = () => {
    if (hasValidSession) {
      refreshFromApi(accessToken, { silent: true });
      if (balanceDisplay.source === 'connect') {
        refreshBalance({ force: true });
      }
      void reloadHelper();
    }
  };
  useForegroundRefresh(resync);
  // The same silent re-sync when coming back to the wallet from a screen
  // opened over it (Stripe Connect onboarding, payment methods). The tab
  // shell stays mounted under those now, so the mount refresh above no
  // longer runs on return.
  useRefreshOnReturn(resync);

  const onRefresh = useCallback(async () => {
    if (!hasValidSession) return;
    setRefreshing(true);
    try {
      // Silent: the RefreshControl already shows its own spinner, so we don't
      // also flip the balance skeleton.
      await Promise.all([
        refreshFromApi(accessToken, { silent: true }),
        balanceDisplay.source === 'connect'
          ? refreshBalance({ force: true })
          : Promise.resolve(),
        reloadHelper(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [accessToken, balanceDisplay.source, hasValidSession, refreshFromApi, refreshBalance, reloadHelper]);

  const handleAddMoney = async (amount: number) => {
    // AddMoneyScreen now handles Stripe integration internally
    setShowAddMoney(false);
    // Refresh wallet after adding money, only if we have a valid session
    const hasValidSession = session?.access_token && session?.user?.id &&
      session.user.id !== '00000000-0000-0000-0000-000000000001';
    if (hasValidSession) {
      refreshFromApi(accessToken, { silent: true });
    }
  };

  const insets = useSafeAreaInsets();

  const renderEmptyTransactions = useCallback(
    () => (
      <View style={[s.sectionPad, { flex: 1 }]}>
        <View style={{ minHeight: 200 }}>
          {syncFailed ? (
            <EmptyState
              icon="cloud-off"
              tone="info"
              title="We couldn't load your transactions"
              description="Your money is safe. Check your connection and try again."
              actionLabel="Try again"
              onAction={() => void onRefresh()}
              style={{ paddingVertical: 40 }}
            />
          ) : (
          <EmptyState
            icon="receipt-long"
            title="No transactions yet"
            description="What you pay for bounties, and what you earn from them, will be listed here."
            actionLabel="Find work nearby"
            // Inside the tabs these only switch tab; opened on its own, the
            // Wallet has to open them.
            onAction={onBack ?? (() => router.push(bountyAppTabPath('bounty') as never))}
            secondaryActionLabel="Post a bounty"
            onSecondaryAction={() =>
              onBack ? requestComposer('wallet_empty') : router.push(bountyAppTabPath('postings') as never)
            }
            style={{ paddingVertical: 40 }}
          />
          )}
        </View>
      </View>
    ),
    [s, router, onBack, syncFailed, onRefresh]
  );

  const renderTransactionItem = useCallback(
    ({ item: tx }: { item: WalletTransactionRecord }) => {
      const isPositive = tx.amount > 0;
      const amountColor = isPositive ? theme.success : theme.text;
      const status = tx.details.status?.toLowerCase();
      const statusLabel = status === 'pending' ? 'Pending' : status === 'failed' ? 'Failed' : null;
      const statusColor = status === 'failed' ? theme.error : status === 'pending' ? theme.warning : theme.success;

      return (
        <View style={[s.sectionPad, { marginTop: 8 }]}>
          <View style={s.bountyCard}>
            <View style={s.bountyIcon}>
              <MaterialIcons name={getTransactionIconName(tx)} size={20} color={theme.text} />
            </View>
            <View style={s.bountyBody}>
              <View style={s.bountyTopRow}>
                <Text style={s.bountyName} numberOfLines={1} ellipsizeMode="tail">
                  {getTransactionLabel(tx)}
                </Text>
                <Text style={[s.bountyAmount, { color: amountColor }]} numberOfLines={1}>
                  {isPositive ? '+' : '-'}
                  {formatCurrency(Math.abs(tx.amount))}
                </Text>
              </View>
              <View style={s.bountyBottomRow}>
                <Text style={s.bountyDate}>{format(tx.date, 'MMM d · h:mm a')}</Text>
                {statusLabel && (
                  <View style={s.bountyStatusRow}>
                    <View style={[s.bountyStatusDot, { backgroundColor: statusColor }]} />
                    <Text style={[s.bountyStatusText, { color: statusColor }]}>{statusLabel}</Text>
                  </View>
                )}
              </View>
            </View>
          </View>
        </View>
      );
    },
    [s, theme]
  );

  // Android back does what each one's own arrow does.
  useTabInnerBack('wallet', () => setShowWithdraw(false), showWithdraw)
  useTabInnerBack('wallet', () => setShowAddMoney(false), showAddMoney)
  useTabInnerBack('wallet', () => setShowTransactionHistory(false), showTransactionHistory)

  if (showWithdraw) {
    return (
      <WithdrawWithBankScreen
        onBack={() => setShowWithdraw(false)}
        balance={balance}
        onTheWayCents={onTheWayCents}
      />
    );
  }
  if (showAddMoney) {
    return <AddMoneyScreen onBack={() => setShowAddMoney(false)} onAddMoney={handleAddMoney} />;
  }
  if (showTransactionHistory) {
    return <TransactionHistoryScreen onBack={() => setShowTransactionHistory(false)} />;
  }




  return (
    // The page colour runs under the status bar; the list starts below it.
    <View style={[s.container, { paddingTop: insets.top }]}>
      {/* Connection Status Banner - appears at top when offline */}
      <ConnectionStatus showQueueCount={true} />
      {/* Payout Failed Banner - shown when most recent payout failed */}
      <PayoutFailedBanner />
      <FlatList<WalletTransactionRecord>
        style={s.container}
        data={transactions}
        keyExtractor={(tx: WalletTransactionRecord) => tx.id}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: insets.bottom + 18 }}
        removeClippedSubviews={true}
        maxToRenderPerBatch={5}
        windowSize={5}
        initialNumToRender={3}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.primary} />
        }
        ListHeaderComponent={() => (
          <>
            {/* Header */}
            <View style={s.header}>
              <View style={s.headerTitleRow}>
                <BrandingLogo size="medium" />
              </View>
            </View>

            {/* Balance Card */}
            <View style={s.sectionPad}>
              {/* No "Security Notice" (E2E-21). secureStoreAvailable is false
                  when SecureStore can't write the wallet cache: always on web
                  (expo-secure-store has no web store), rarely on a phone whose
                  keychain/keystore errors. Wallet keys never fall back to plain
                  storage (lib/utils/secure-storage SENSITIVE_KEYS), so nothing is
                  stored unencrypted: the balance and history just load from the
                  server each time. Nothing for the person to do, so nothing to
                  show; wallet-context logs it. */}
              <View style={s.balanceCard}>
                <View style={s.balanceCardHeader}>
                  <Text style={s.balanceLabel}>
                    {balanceDisplay.source === 'connect' ? 'AVAILABLE BALANCE' : WALLET_COPY.walletBalanceLabel}
                  </Text>
                  {balanceDisplay.isLoading ? (
                    <Skeleton style={s.balanceSkeleton} />
                  ) : (
                    <Text
                      style={[s.balanceAmount, balanceDisplay.isStale && s.balanceAmountStale]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.7}
                      accessibilityLabel={
                        balanceDisplay.source === 'ledger'
                          ? `${WALLET_COPY.walletBalanceLabel}: ${formatCurrencyCents(balanceDisplay.amountCents, balanceDisplay.currency)}`
                          : undefined
                      }
                    >
                      {formatCurrencyCents(balanceDisplay.amountCents, balanceDisplay.currency)}
                    </Text>
                  )}

                  {/* Two balances: only money earned from completed bounties
                      can be cashed out. Ledger path only: the Connect figure
                      above is already what can be paid out. */}
                  {balanceDisplay.source === 'ledger' && !balanceDisplay.isLoading && (
                    <Text style={s.cashOutLine} testID="wallet-cash-out-line">
                      {`${WALLET_COPY.cashOutLabel}: ${formatCurrency(split.cashOutAvailable)}`}
                    </Text>
                  )}

                  {/* Funds Stripe is still clearing. Shown so a hunter who was
                      just paid understands why the number is lower than the
                      bounty they completed, rather than assuming money is missing. */}
                  {!balanceDisplay.isLoading &&
                    !balanceDisplay.error &&
                    balanceDisplay.pendingCents > 0 && (
                      <Text style={s.balancePending}>
                        {formatCurrencyCents(balanceDisplay.pendingCents, balanceDisplay.currency)} clearing
                      </Text>
                    )}

                  {/* Stripe read failed. Never silently substitute a locally
                      derived figure — say the number may be out of date and
                      offer a retry. */}
                  {!!balanceDisplay.error && (
                    <View style={s.balanceErrorRow}>
                      <Text style={s.balanceErrorText} numberOfLines={2}>
                        {balanceDisplay.isStale
                          ? 'Balance may be out of date.'
                          : balanceDisplay.error}
                      </Text>
                      <TouchableOpacity
                        onPress={() => {
                          triggerHaptic('light');
                          balanceDisplay.refresh({ force: true });
                        }}
                        disabled={balanceDisplay.isRefreshing}
                        accessibilityRole="button"
                        accessibilityLabel="Retry loading balance"
                      >
                        <Text style={s.balanceRetryText}>
                          {balanceDisplay.isRefreshing ? 'Retrying…' : 'Retry'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  )}

                  {/* Connect onboarding not finished: an honest CTA beats a
                      $0 that reads like the money vanished. */}
                  {!balanceDisplay.isLoading &&
                    !balanceDisplay.error &&
                    !balanceDisplay.hasConnectAccount && (
                      <Text style={s.balanceErrorText}>
                        Finish setting up payouts to receive and withdraw earnings.
                      </Text>
                    )}
                </View>
                <TrustSafetyNotice message={trustSafetyStrings.paymentProtection} />
                <View style={s.balanceActionsRow}>
                  <TouchableOpacity
                    style={s.actionButton}
                    onPress={() => {
                      triggerHaptic('medium');
                      setShowAddMoney(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Add money to wallet"
                    accessibilityHint="Add funds to your wallet using a payment method"
                  >
                    <MaterialIcons name="add" size={20} color="#ffffff" accessibilityElementsHidden={true} />
                    <Text style={s.actionButtonText} numberOfLines={1}>Add money</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={nothingToCashOut ? [s.actionButton, s.actionButtonQuiet] : s.actionButton}
                    onPress={() => {
                      triggerHaptic('medium');
                      setShowWithdraw(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Withdraw money from wallet"
                    accessibilityHint={
                      nothingToCashOut
                        ? 'Nothing can be cashed out yet. Opens the withdraw screen, which says why.'
                        : 'Transfer funds from your wallet to your bank account'
                    }
                    testID="wallet-withdraw-button"
                  >
                    {/* A bank, not a dropdown chevron: this moves money out, it doesn't expand anything (#1211). */}
                    <MaterialIcons
                      name="account-balance"
                      size={20}
                      color={nothingToCashOut ? quietActionColor : '#ffffff'}
                      accessibilityElementsHidden={true}
                    />
                    <Text
                      style={nothingToCashOut ? [s.actionButtonText, { color: quietActionColor }] : s.actionButtonText}
                      numberOfLines={1}
                    >
                      Withdraw
                    </Text>
                  </TouchableOpacity>
                </View>

                {/* Return unspent added money to the card it came from. Shown
                    only when there is some; the server returns 0 for
                    suspended and banned accounts. */}
                {balanceDisplay.source === 'ledger' && split.refundableToCard > 0 && refundStep === 'idle' && (
                  <TouchableOpacity
                    style={s.refundLink}
                    onPress={() => {
                      triggerHaptic('light');
                      setRefundMessage(null);
                      setRefundStep('confirm');
                    }}
                    accessibilityRole="button"
                    accessibilityHint={`Sends ${formatCurrency(split.refundableToCard)} back to the card you paid with`}
                    testID="wallet-refund-to-card"
                  >
                    <Text style={s.refundLinkText}>{WALLET_COPY.refundAction}</Text>
                  </TouchableOpacity>
                )}
                {refundStep !== 'idle' && (
                  <View style={s.refundConfirm} testID="wallet-refund-confirm">
                    <Text style={s.refundConfirmText}>
                      Send {formatCurrency(split.refundableToCard)} back to the card you paid with?
                    </Text>
                    <View style={s.refundConfirmRow}>
                      <TouchableOpacity
                        style={[s.refundConfirmButton, s.refundConfirmSecondary]}
                        onPress={() => setRefundStep('idle')}
                        disabled={refundStep === 'working'}
                        accessibilityRole="button"
                      >
                        <Text style={s.refundConfirmSecondaryText}>Not now</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={s.refundConfirmButton}
                        disabled={refundStep === 'working'}
                        accessibilityRole="button"
                        accessibilityState={{ busy: refundStep === 'working' }}
                        onPress={async () => {
                          setRefundStep('working');
                          try {
                            const result = await refundUnspentToCard();
                            setRefundMessage(describeRefundToCard(result));
                          } catch (err) {
                            setRefundMessage(
                              err instanceof RefundToCardError
                                ? err.message
                                : 'Could not return the money to your card. Please try again.'
                            );
                          } finally {
                            setRefundStep('idle');
                            if (accessToken) {
                              refreshFromApi(accessToken, { force: true }).catch(() => {});
                            }
                          }
                        }}
                      >
                        <Text style={s.actionButtonText}>
                          {refundStep === 'working' ? 'Sending…' : 'Yes, send it back'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}
                {!!refundMessage && refundStep === 'idle' && (
                  <Text style={s.refundResult} accessibilityLiveRegion="polite">
                    {refundMessage}
                  </Text>
                )}
              </View>
            </View>


            {/* Linked Accounts Section */}
            <View style={s.sectionPad}>
              <View style={s.sectionHeaderRow}>
                <Text style={s.sectionTitle}>Linked accounts</Text>
                <TouchableOpacity
                  onPress={() => setShowPaymentMethods(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Manage payment methods"
                  accessibilityHint="Add, remove, or update payment methods"
                >
                  <Text style={s.sectionManage}>Manage</Text>
                </TouchableOpacity>
              </View>

              {/* Render payment methods without a nested VirtualizedList to avoid scrolling conflicts */}
              {stripeLoading ? (
                <View style={{ paddingVertical: SPACING.COMPACT_GAP }}>
                  <PaymentMethodSkeleton count={2} />
                </View>
              ) : stripeError ? (
                <View
                  style={s.accountCard}
                  accessible={true}
                  accessibilityRole="alert"
                  accessibilityLabel="Unable to load payment methods. Service may be temporarily unavailable."
                >
                  <View style={[s.accountIcon, { backgroundColor: theme.error }]}>
                    <MaterialIcons name="cloud-off" size={24} color="#ffffff" accessibilityElementsHidden={true} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={s.accountName}>Unable to Load Payment Methods</Text>
                    <Text style={s.accountSub}>Service temporarily unavailable</Text>
                  </View>
                  <TouchableOpacity
                    onPress={loadPaymentMethods}
                    style={{ paddingHorizontal: 12, paddingVertical: 6 }}
                    accessibilityRole="button"
                    accessibilityLabel="Retry loading payment methods"
                    accessibilityHint="Double tap to reload payment methods"
                  >
                    <MaterialIcons name="refresh" size={20} color={theme.textSecondary} accessibilityElementsHidden={true} />
                  </TouchableOpacity>
                </View>
              ) : paymentMethods.length === 0 ? (
                <TouchableOpacity accessibilityRole="button"
                  style={s.accountCard}
                  onPress={() => setShowPaymentMethods(true)}
                >
                  <View style={s.accountIcon}>
                    <MaterialIcons name="add" size={24} color={theme.text} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={s.accountName}>Add payment method</Text>
                    <Text style={s.accountSub}>No payment methods added yet</Text>
                  </View>
                </TouchableOpacity>
              ) : (
                <View style={{ paddingBottom: SPACING.COMPACT_GAP }}>
                  {paymentMethods.map((method: StripePaymentMethod, index: number) => (
                    <View key={method.id} style={s.accountCard}>
                      <View style={s.accountIcon}>
                        <MaterialIcons name="credit-card" size={24} color={theme.text} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={s.accountName}>
                          {stripeService.formatCardDisplay(method)}
                        </Text>
                        <Text style={s.accountSub}>
                          {index === 0 ? 'Default Payment Method' : `Added ${new Date(method.created * 1000).toLocaleDateString()}`}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </View>

            {/* Transaction History header (moved into header so it renders once) */}
            <View style={[s.sectionPad, { marginTop: 8 }]}>
              <View style={s.sectionHeaderRow}>
                <Text style={s.sectionTitle}>Transaction history</Text>
                <TouchableOpacity accessibilityRole="button" onPress={() => setShowTransactionHistory(true)}>
                  <Text style={s.sectionManage}>View all</Text>
                </TouchableOpacity>
              </View>
            </View>
          </>
        )}
        // "No transactions yet" is a claim about someone's money: not while
        // the list is still being read.
        ListEmptyComponent={
          walletLoading || (awaitingFirstSync && hasValidSession) ? (
            <View style={s.sectionPad}>
              <TransactionsListSkeleton count={3} />
            </View>
          ) : (
            renderEmptyTransactions
          )
        }
        renderItem={renderTransactionItem}
      />

      {/* Modals should be rendered outside the main ScrollView to avoid nesting VirtualizedLists */}
      <PaymentMethodsModal isOpen={showPaymentMethods} onClose={() => setShowPaymentMethods(false)} />
    </View>
  );

}

export default withReplayMask(WalletScreen);

function makeStyles(t: AppTheme) { return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: t.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 20,
    paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
    backgroundColor: t.background,
    gap: SPACING.COMPACT_GAP,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.COMPACT_GAP,
    transform: [
      { translateY: -2 },
      { translateX: -2 },
    ],
  },
  headerTitle: {
    color: t.text,
    fontSize: HEADER_LAYOUT.titleFontSize,
    fontWeight: 'bold',
    letterSpacing: TYPOGRAPHY.LETTER_SPACING_WIDE,
  },
  backButton: {
    padding: SPACING.COMPACT_GAP,
    minWidth: SIZING.MIN_TOUCH_TARGET,
    minHeight: SIZING.MIN_TOUCH_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sectionPad: {
    paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
    marginBottom: SPACING.SECTION_GAP,
  },
  balanceCard: {
    backgroundColor: t.surface,
    borderRadius: SPACING.SCREEN_HORIZONTAL,
    padding: SPACING.CARD_PADDING,
    shadowColor: '#000',
    shadowOpacity: 0.1,
    shadowRadius: 8,
    marginBottom: SPACING.COMPACT_GAP,
  },
  balanceCardHeader: {
    alignItems: 'center',
    marginBottom: SPACING.SCREEN_HORIZONTAL,
  },
  balanceLabel: {
    color: t.primaryLight,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    textTransform: 'uppercase',
    fontWeight: 'bold',
  },
  balanceAmount: {
    color: t.text,
    fontSize: 32,
    fontWeight: 'bold',
    marginTop: 4,
  },
  balanceSkeleton: {
    width: 120,
    height: 32,
    borderRadius: 8,
    marginTop: 4,
  },
  // Dimmed while the figure on screen is unconfirmed by the latest fetch, so
  // a stale number never reads as a freshly verified one.
  balanceAmountStale: {
    opacity: 0.55,
  },
  balancePending: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    marginTop: 2,
  },
  cashOutLine: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    marginTop: 4,
  },
  refundLink: {
    alignSelf: 'center',
    marginTop: SPACING.ELEMENT_GAP,
    minHeight: SIZING.MIN_TOUCH_TARGET,
    justifyContent: 'center',
    paddingHorizontal: SPACING.COMPACT_GAP,
  },
  refundLinkText: {
    color: t.primaryLight,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    fontWeight: '700',
  },
  refundConfirm: {
    marginTop: SPACING.ELEMENT_GAP,
    gap: SPACING.COMPACT_GAP,
  },
  refundConfirmText: {
    color: t.text,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    textAlign: 'center',
  },
  refundConfirmRow: {
    flexDirection: 'row',
    gap: SPACING.COMPACT_GAP,
  },
  refundConfirmButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: t.primary,
    borderRadius: 12,
    minHeight: SIZING.BUTTON_HEIGHT_DEFAULT,
  },
  refundConfirmSecondary: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: t.border ?? t.textSecondary,
  },
  refundConfirmSecondaryText: {
    color: t.text,
    fontWeight: '600',
  },
  refundResult: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    textAlign: 'center',
    marginTop: SPACING.COMPACT_GAP,
  },
  balanceErrorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.COMPACT_GAP,
    marginTop: 4,
  },
  balanceErrorText: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    marginTop: 4,
    textAlign: 'center',
  },
  balanceRetryText: {
    color: t.primaryLight,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    fontWeight: '700',
  },
  balanceActionsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: SPACING.ELEMENT_GAP,
    gap: SPACING.COMPACT_GAP,
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.primary,
    borderRadius: 12,
    paddingVertical: SPACING.ELEMENT_GAP,
    // 12, not 18: at 360pt wide "Add money" wrapped onto two lines.
    paddingHorizontal: 12,
    flex: 1,
    justifyContent: 'center',
    minHeight: SIZING.BUTTON_HEIGHT_DEFAULT,
    gap: 6,
  },
  // Same size as actionButton, outline only (#1211).
  actionButtonQuiet: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    borderColor: t.primaryLight,
  },
  actionButtonText: {
    color: '#fff',
    fontSize: TYPOGRAPHY.SIZE_BODY,
    fontWeight: 'bold',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: SPACING.COMPACT_GAP,
  },
  sectionTitle: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_BODY,
    fontWeight: 'bold',
  },
  sectionManage: {
    color: t.primaryLight,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    fontWeight: 'bold',
    minWidth: SIZING.MIN_TOUCH_TARGET,
    minHeight: SIZING.MIN_TOUCH_TARGET,
    lineHeight: SIZING.MIN_TOUCH_TARGET,
    textAlign: 'center',
    textAlignVertical: 'center',
  },
  accountCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.surface,
    borderRadius: SPACING.ELEMENT_GAP,
    padding: SPACING.SCREEN_HORIZONTAL,
    marginBottom: SPACING.COMPACT_GAP,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 6,
    minHeight: SIZING.MIN_TOUCH_TARGET + SPACING.ELEMENT_GAP,
  },
  accountIcon: {
    height: SIZING.AVATAR_MEDIUM,
    width: SIZING.AVATAR_MEDIUM,
    backgroundColor: t.surfaceSecondary,
    borderRadius: SPACING.COMPACT_GAP,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: SPACING.ELEMENT_GAP,
  },
  accountName: {
    color: t.text,
    fontSize: TYPOGRAPHY.SIZE_BODY,
    fontWeight: 'bold',
  },
  accountSub: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL - 1,
  },
  bountyCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.surface,
    borderRadius: SPACING.ELEMENT_GAP,
    padding: SPACING.SCREEN_HORIZONTAL,
    marginBottom: SPACING.COMPACT_GAP,
    borderWidth: 1,
    ...t.insetBorder, // pressed-in edge: dark top → light bottom
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 6,
  },
  bountyIcon: {
    height: SIZING.AVATAR_MEDIUM,
    width: SIZING.AVATAR_MEDIUM,
    borderRadius: SIZING.AVATAR_MEDIUM / 2,
    backgroundColor: t.surfaceSecondary,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: SPACING.ELEMENT_GAP,
    flexShrink: 0,
  },
  bountyBody: {
    flex: 1,
    minWidth: 0,
  },
  bountyTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bountyBottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  bountyName: {
    color: t.text,
    fontSize: TYPOGRAPHY.SIZE_BODY,
    fontWeight: '600',
    flex: 1,
    marginRight: 10,
  },
  bountyAmount: {
    fontSize: TYPOGRAPHY.SIZE_BODY,
    fontWeight: '700',
    letterSpacing: 0.2,
    flexShrink: 0,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  bountyDate: {
    color: t.textSecondary,
    fontSize: TYPOGRAPHY.SIZE_SMALL - 1,
  },
  bountyStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  bountyStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  bountyStatusText: {
    fontSize: TYPOGRAPHY.SIZE_SMALL - 1,
    fontWeight: '500',
    textTransform: 'capitalize',
  },
  emptyState: {
    paddingVertical: SPACING.SECTION_GAP,
    alignItems: 'center',
  },
  emptyStateText: {
    color: t.primaryLight,
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    opacity: 0.9,
  },
  // bottom nav indicator removed; using shared BottomNav at app level
}); }
