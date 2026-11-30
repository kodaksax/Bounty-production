"use client"


import MaterialIcons from '@expo/vector-icons/MaterialIcons';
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
import { PaymentMethodSkeleton } from "../../components/ui/skeleton-loaders";
import { TrustSafetyNotice } from "../../components/ui/trust-safety-notice";
import { OnTheWayCard, OnTheWayEmptyCard, ReadyToMoveCard, ToYourBankCard, WalletSectionTitle } from "../../components/wallet/helper-wallet-sections";
import { PayoutSetupCard, payoutOnboardingHref } from "../../components/wallet/payout-setup-card";
import { WithdrawWithBankScreen } from "../../components/withdraw-with-bank-screen";
import { useAuthContext } from '../../hooks/use-auth-context';
import { useConnectEligibility } from '../../hooks/use-connect-eligibility';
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
import { formatCents } from '../../lib/utils/hunter-stage-copy';
import { describeHistoryRow, describeOnTheWay, payoutSetupAmount, shouldShowPayoutSetup, walletSections } from '../../lib/wallet/helper-wallet';
import { useWallet, type WalletTransactionRecord } from '../../lib/wallet-context';


interface WalletScreenProps {
  onBack?: () => void
}

export function WalletScreen({ onBack }: WalletScreenProps = {}) {
  const [showWithdraw, setShowWithdraw] = useState(false)
  const [showAddMoney, setShowAddMoney] = useState(false)
  const [showPaymentMethods, setShowPaymentMethods] = useState(false)
  const [showTransactionHistory, setShowTransactionHistory] = useState(false)
  const { balance, transactions, refreshFromApi } = useWallet();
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

  // Held jobs, helper/poster activity and the job names behind history rows.
  const helper = useHelperWallet(hasValidSession ? session?.user?.id : null, transactions);
  const onTheWay = useMemo(() => describeOnTheWay(helper.heldJobs), [helper.heldJobs]);
  // Unknown (still loading, or the read failed) counts as "show it": a poster
  // must never lose "Add money" and their cards to a slow or failed jobs read
  // (#1037 review). Once both are known, the sections settle.
  const sections = walletSections({
    helperActivity: helper.helperActivity !== false,
    hasPosted: helper.hasPosted !== false,
  });
  // Whether payouts are on (POST /connect/verify-onboarding); the setup card
  // shows only once that answers "no".
  const eligibility = useConnectEligibility();
  const showSetup = shouldShowPayoutSetup(eligibility);
  const reloadHelper = helper.reload;
  const refreshEligibility = eligibility.refresh;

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
      void helper.reload();
      void eligibility.refresh();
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
        refreshEligibility(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [accessToken, balanceDisplay.source, hasValidSession, refreshFromApi, refreshBalance, reloadHelper, refreshEligibility]);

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
          <EmptyState
            icon="receipt-long"
            title="Nothing here yet"
            description="Money you're paid, add or move to your bank will show up here."
            actionLabel="Find a job"
            onAction={() => router.push('/tabs/bounty-app')}
            style={{ paddingVertical: 40 }}
          />
        </View>
      </View>
    ),
    [s, router]
  );

  const renderTransactionItem = useCallback(
    ({ item: tx }: { item: WalletTransactionRecord }) => {
      const row = describeHistoryRow(tx, helper.historyJobs);
      const amountColor = row.positive ? theme.success : theme.text;
      const status = tx.details.status?.toLowerCase();
      // Only say something when it isn't simply done.
      const statusWord = status === 'failed' ? 'Failed' : status === 'pending' ? 'Pending' : null;
      const statusColor = status === 'failed' ? theme.error : theme.warning;

      return (
        <View style={[s.sectionPad, { marginTop: 8, marginBottom: 0 }]}>
          <View style={s.bountyCard} accessible accessibilityLabel={[row.title, row.detail, row.amount, statusWord].filter(Boolean).join(', ')}>
            <View style={s.bountyIcon}>
              <MaterialIcons name={historyIcon(tx)} size={20} color={theme.text} />
            </View>
            <View style={s.bountyBody}>
              <View style={s.bountyTopRow}>
                <Text style={s.bountyName} testID={`wallet-history-title-${tx.id}`}>
                  {row.title}
                </Text>
                <Text style={[s.bountyAmount, { color: amountColor }]} numberOfLines={1}>
                  {row.amount}
                </Text>
              </View>
              <View style={s.bountyBottomRow}>
                <Text style={s.bountyDate}>{row.detail}</Text>
                {statusWord && (
                  <View style={s.bountyStatusRow}>
                    <View style={[s.bountyStatusDot, { backgroundColor: statusColor }]} />
                    <Text style={[s.bountyStatusText, { color: statusColor }]}>{statusWord}</Text>
                  </View>
                )}
              </View>
            </View>
          </View>
        </View>
      );
    },
    [s, theme, helper.historyJobs]
  );

  if (showWithdraw) {
    return (
      <WithdrawWithBankScreen
        onBack={() => setShowWithdraw(false)}
        balance={balance}
        onTheWayCents={onTheWay?.netCents ?? 0}
      />
    );
  }
  if (showAddMoney) {
    return <AddMoneyScreen onBack={() => setShowAddMoney(false)} onAddMoney={handleAddMoney} />;
  }
  if (showTransactionHistory) {
    return <TransactionHistoryScreen onBack={() => setShowTransactionHistory(false)} />;
  }

  const balanceText = formatCents(balanceDisplay.amountCents / 100);
  const balanceErrorText = balanceDisplay.error
    ? balanceDisplay.isStale
      ? 'This may be out of date.'
      : "We couldn't load this."
    : null;

  // "Add your bank so we can send your $X": what's coming plus what's ready.
  const setupAmount = balanceDisplay.isLoading
    ? null
    : payoutSetupAmount(balanceDisplay.amountCents + (onTheWay?.netCents ?? 0));

  // Helper side, three lines: what's on the way, what's ready to take out, and
  // how it reaches the bank (Whole-Job Test rerun: 2 of 2 first-time helpers
  // couldn't say any of the three).
  const helperSection = (
    <View style={[s.sectionPad, s.stack]} key="helper">
      {helper.error ? (
        // The jobs read failed: say so, with a way to try again, rather than
        // leaving "On the way" silently empty (#1037 review).
        <View
          style={s.accountCard}
          accessible={true}
          accessibilityRole="alert"
          accessibilityLabel={helper.error}
          testID="wallet-helper-error"
        >
          <View style={[s.accountIcon, { backgroundColor: theme.error }]}>
            <MaterialIcons name="cloud-off" size={24} color="#ffffff" accessibilityElementsHidden={true} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={s.accountName}>{helper.error}</Text>
            <Text style={s.accountSub}>Check your connection and try again.</Text>
          </View>
          <TouchableOpacity
            onPress={() => {
              triggerHaptic('light');
              void helper.reload();
            }}
            style={{ paddingHorizontal: 12, paddingVertical: 6, minHeight: 48, justifyContent: 'center' }}
            accessibilityRole="button"
            accessibilityLabel="Try loading your jobs again"
            testID="wallet-helper-retry"
          >
            <MaterialIcons name="refresh" size={20} color={theme.textSecondary} accessibilityElementsHidden={true} />
          </TouchableOpacity>
        </View>
      ) : null}
      {onTheWay ? (
        <OnTheWayCard
          onTheWay={onTheWay}
          onOpenJob={(id) => router.push({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: id } } as never)}
        />
      ) : !helper.loading && !helper.error ? (
        <OnTheWayEmptyCard />
      ) : null}
      <ReadyToMoveCard
        amount={balanceText}
        loading={balanceDisplay.isLoading}
        stale={balanceDisplay.isStale}
        errorText={balanceErrorText}
        retrying={balanceDisplay.isRefreshing}
        onRetry={() => {
          triggerHaptic('light');
          balanceDisplay.refresh({ force: true });
        }}
        canMove={!showSetup}
        onMove={() => {
          triggerHaptic('medium');
          setShowWithdraw(true);
        }}
      />
      {showSetup ? (
        <PayoutSetupCard
          hasStartedAccount={eligibility.connectedAccountExists === true}
          amount={setupAmount}
          onPress={() => router.push(payoutOnboardingHref(eligibility.connectedAccountExists))}
        />
      ) : !eligibility.loading ? (
        <ToYourBankCard />
      ) : null}
    </View>
  );

  // "Paying for jobs": adding money and the cards used to pay, for posters.
  const payingSection = (
    <View style={[s.sectionPad, s.stack]} key="paying" testID="wallet-paying-section">
      <WalletSectionTitle>Paying for jobs</WalletSectionTitle>
      {!sections.includes('helper') ? (
        <View style={s.payingBalanceRow}>
          <Text style={s.accountSub}>In your wallet</Text>
          <Text style={s.accountName}>{balanceDisplay.isLoading ? '…' : balanceText}</Text>
        </View>
      ) : null}
      <TouchableOpacity
        style={s.actionButton}
        onPress={() => {
          triggerHaptic('medium');
          setShowAddMoney(true);
        }}
        accessibilityRole="button"
        accessibilityLabel="Add money"
        accessibilityHint="Add money to your wallet to pay for jobs"
        testID="wallet-add-money"
      >
        <MaterialIcons name="add" size={20} color="#ffffff" accessibilityElementsHidden={true} />
        <Text style={s.actionButtonText}>Add money</Text>
      </TouchableOpacity>

      <View style={s.sectionHeaderRow}>
        <Text style={s.sectionTitle}>Cards you pay with</Text>
        <TouchableOpacity
          onPress={() => setShowPaymentMethods(true)}
          accessibilityRole="button"
          accessibilityLabel="Manage the cards you pay with"
        >
          <Text style={s.sectionManage}>Manage</Text>
        </TouchableOpacity>
      </View>

      {/* Render payment methods without a nested VirtualizedList to avoid scrolling conflicts */}
      {stripeLoading ? (
        <View style={{ paddingVertical: SPACING.COMPACT_GAP }}>
          <PaymentMethodSkeleton />
          <PaymentMethodSkeleton />
        </View>
      ) : stripeError ? (
        <View
          style={s.accountCard}
          accessible={true}
          accessibilityRole="alert"
          accessibilityLabel="We couldn't load your cards."
        >
          <View style={[s.accountIcon, { backgroundColor: theme.error }]}>
            <MaterialIcons name="cloud-off" size={24} color="#ffffff" accessibilityElementsHidden={true} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={s.accountName}>{"We couldn't load your cards"}</Text>
            <Text style={s.accountSub}>Check your connection and try again.</Text>
          </View>
          <TouchableOpacity
            onPress={loadPaymentMethods}
            style={{ paddingHorizontal: 12, paddingVertical: 6 }}
            accessibilityRole="button"
            accessibilityLabel="Try loading your cards again"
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
            <Text style={s.accountName}>Add a card to pay with</Text>
            <Text style={s.accountSub}>{"For paying the people you hire. This isn't where you get paid."}</Text>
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
                  {index === 0 ? 'Used first' : `Added ${new Date(method.created * 1000).toLocaleDateString()}`}
                </Text>
              </View>
            </View>
          ))}
        </View>
      )}
    </View>
  );

  return (
    <>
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

            {/* No "Security Notice" (E2E-21). secureStoreAvailable is false
                when SecureStore can't write the wallet cache: always on web
                (expo-secure-store has no web store), rarely on a phone whose
                keychain/keystore errors. Wallet keys never fall back to plain
                storage (lib/utils/secure-storage SENSITIVE_KEYS), so nothing is
                stored unencrypted: the balance and history just load from the
                server each time. Nothing for the person to do, so nothing to
                show; wallet-context logs it. */}

            {sections.map((section) => (section === 'helper' ? helperSection : payingSection))}

            <View style={s.sectionPad}>
              <TrustSafetyNotice message={trustSafetyStrings.paymentProtection} />
            </View>

            {/* History header (in the list header so it renders once) */}
            <View style={[s.sectionPad, { marginTop: 8, marginBottom: 0 }]}>
              <WalletSectionTitle
                action={
                  <TouchableOpacity accessibilityRole="button" onPress={() => setShowTransactionHistory(true)}>
                    <Text style={s.sectionManage}>View all</Text>
                  </TouchableOpacity>
                }
              >
                History
              </WalletSectionTitle>
            </View>
          </>
        )}
        ListEmptyComponent={renderEmptyTransactions}
        renderItem={renderTransactionItem}
      />

      {/* Modals should be rendered outside the main ScrollView to avoid nesting VirtualizedLists */}
      <PaymentMethodsModal isOpen={showPaymentMethods} onClose={() => setShowPaymentMethods(false)} />
    </>
  );

}

/** Direction glyph per row. */
function historyIcon(tx: WalletTransactionRecord): keyof typeof MaterialIcons.glyphMap {
  switch (tx.type) {
    case 'deposit':
    case 'bounty_received':
    case 'release':
      return 'arrow-downward';
    case 'withdrawal':
      return 'account-balance';
    case 'escrow':
    case 'bounty_posted':
      return 'lock';
    case 'refund':
      return 'refresh';
    case 'bounty_completed':
      return 'check-circle';
    default:
      return 'receipt-long';
  }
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
  stack: {
    gap: SPACING.ELEMENT_GAP,
  },
  payingBalanceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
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
    backgroundColor: t.border ?? 'rgba(255,255,255,0.12)',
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
    paddingHorizontal: 18,
    flex: 1,
    justifyContent: 'center',
    minHeight: SIZING.BUTTON_HEIGHT_DEFAULT,
    gap: SPACING.COMPACT_GAP,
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
