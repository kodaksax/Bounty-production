import { MaterialIcons } from '@expo/vector-icons';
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
import { getBottomNavBaseClearance } from '../lib/constants/navigation';
import type { UseConnectEligibilityResult } from '../hooks/use-connect-eligibility';
import type { UsePayoutMethodsResult } from '../hooks/use-payout-methods';
import { config } from '../lib/config';
import { API_BASE_URL } from '../lib/config/api';
import { formatCurrency } from '../lib/utils';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { useWallet } from '../lib/wallet-context';
import { WithdrawalConfirmSheet } from './ui/withdrawal-confirm-sheet';
import { WithdrawalResultScreen, type WithdrawalResultStatus } from './ui/withdrawal-result-screen';
import { WithdrawalVerifyingScreen } from './ui/withdrawal-verifying-screen';
import { KeyboardAwareScrollView, KeyboardAvoidingScreen } from './ui/keyboard-avoiding';
import { useTabInnerBack } from '../hooks/useTabInnerBack';

// Mirrors the server-side defaults (INSTANT_PAYOUT_FEE_PERCENT /
// INSTANT_PAYOUT_FEE_MIN_USD in supabase/functions/connect/index.ts) for
// PRE-CONFIRMATION display only. The authoritative fee is always whatever
// POST /connect/instant-payout / the resulting webhook actually records.
const ESTIMATED_FEE_PERCENT = 1;
const ESTIMATED_FEE_MIN_USD = 0.5;
function estimateFee(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.max(Math.round(amount * ESTIMATED_FEE_PERCENT) / 100, ESTIMATED_FEE_MIN_USD);
}

// Human-readable copy for Stripe's account.requirements.disabled_reason
// codes (https://docs.stripe.com/api/accounts/object#account_object-requirements-disabled_reason).
// Falls back to a lightly formatted version of the raw code for any value
// not explicitly listed, so a new/unmapped Stripe code still reads as
// plain English instead of a blank/generic message.
const STRIPE_DISABLED_REASON_COPY: Record<string, string> = {
  'requirements.past_due': 'Some account information is overdue — Stripe needs it before payouts can resume.',
  'requirements.pending_verification': 'Stripe is still verifying information you already submitted.',
  listed: 'Stripe flagged this account for additional review.',
  under_review: 'Stripe is reviewing this account.',
  'rejected.fraud': 'Stripe rejected this account for suspected fraud. Contact Stripe support.',
  'rejected.listed': 'Stripe rejected this account. Contact Stripe support.',
  'rejected.terms_of_service': 'Stripe rejected this account for a Terms of Service violation. Contact Stripe support.',
  'rejected.other': 'Stripe rejected this account. Contact Stripe support.',
  'platform_paused': 'Payouts are currently paused for this account.',
  other: 'Stripe needs more information before payouts can resume.',
};
function describeStripeRestriction(code: string): string {
  return STRIPE_DISABLED_REASON_COPY[code] ?? code.replace(/[._]/g, ' ');
}

interface InstantCashOutScreenProps {
  onBack: () => void;
  /** Called after a successful (or gracefully-fallen-back) cash out so the caller can refresh balance/history. */
  onComplete?: () => void;
  balance?: number;
  eligibility: UseConnectEligibilityResult;
  payoutMethods: UsePayoutMethodsResult;
}

export function InstantCashOutScreen({
  onBack,
  onComplete,
  balance: propBalance,
  eligibility,
  payoutMethods,
}: InstantCashOutScreenProps) {
  const [selectedCardId, setSelectedCardId] = useState<string>('');
  const [amount, setAmount] = useState('');
  const [isOpeningDashboard, setIsOpeningDashboard] = useState(false);
  const [showConfirmSheet, setShowConfirmSheet] = useState(false);
  const [cashOutResult, setCashOutResult] = useState<{
    /** 'verifying': sent, but the answer never arrived; it may have gone through. */
    status: WithdrawalResultStatus | 'verifying';
    payoutId?: string | null;
    fellBackToStandard?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
  } | null>(null);

  const { balance: walletBalance, refreshFromApi } = useWallet();
  const { session } = useAuthContext();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();

  const balance = propBalance ?? walletBalance;
  // One idempotency key per cash out, tied to its amount and card and kept
  // until the server answers definitely, so a retry after a timeout replays
  // the original instead of paying out twice. Dropped after a success or a
  // definite failure.
  const cashOutAttemptRef = useRef<{ key: string; amount: number; cardId: string } | null>(null);

  const authHeaders = useCallback(
    () => ({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session?.access_token ?? ''}`,
      ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
    }),
    [session?.access_token]
  );

  const { debitCards, availableBalance, hasInstantEligibleCard, instantCashOutEnabled } = payoutMethods;
  const loading = eligibility.loading || payoutMethods.isLoading;
  const loadError = eligibility.error ?? payoutMethods.error;

  // Auto-select the first instant-eligible card whenever the shared card
  // list changes (e.g. after adding one via the Stripe payout dashboard).
  useEffect(() => {
    if (selectedCardId && debitCards.some(c => c.id === selectedCardId && c.instantEligible)) return;
    const eligibleCard = debitCards.find(c => c.instantEligible);
    if (eligibleCard) setSelectedCardId(eligibleCard.id);
  }, [debitCards, selectedCardId]);

  const parsedAmount = parseFloat(amount);
  const effectiveAvailable = availableBalance ?? balance;
  // instantAvailableCents (the connected account's PRE-transfer
  // balance.instant_available) is deliberately NOT used as a ceiling or
  // eligibility gate here. That figure is necessarily $0 (or residue from a
  // previous instant payout) for any hunter who hasn't already completed a
  // prior withdrawal — money only moves into the connected account's Stripe
  // balance at the moment POST /connect/instant-payout runs its own
  // transfer step, so nothing pre-funds it ahead of time. Gating on it here
  // was the root cause of Instant Cash Out staying permanently
  // locked/disabled for first-time users even after linking an eligible
  // debit card (2026-07-21 audit). The real, live instant-eligibility check
  // happens server-side at request time; if it ever genuinely fails there,
  // the backend gracefully falls back to a standard withdrawal rather than
  // erroring, so no client-side pre-check is needed for safety.
  const isFullyEligible =
    instantCashOutEnabled &&
    eligibility.connectedAccountExists &&
    eligibility.chargesEnabled &&
    eligibility.payoutsEnabled &&
    hasInstantEligibleCard;

  const isCashOutDisabled =
    !isFullyEligible ||
    !amount ||
    isNaN(parsedAmount) ||
    parsedAmount <= 0 ||
    parsedAmount > effectiveAvailable ||
    !selectedCardId;

  const estimatedFee = estimateFee(parsedAmount || 0);
  const estimatedNet = Math.max((parsedAmount || 0) - estimatedFee, 0);
  const selectedCard = debitCards.find(c => c.id === selectedCardId);
  const destinationLabel = selectedCard
    ? `${selectedCard.brand ?? 'card'} •••• ${selectedCard.last4 ?? ''}`
    : 'your debit card';

  const handleCashOut = () => {
    setShowConfirmSheet(true);
  };

  const performCashOut = async () => {
    setCashOutResult({ status: 'processing' });
    try {
      if (!session?.access_token) throw new Error('Not authenticated. Please sign in again.');

      const previous = cashOutAttemptRef.current;
      const attempt =
        previous && previous.amount === parsedAmount && previous.cardId === selectedCardId
          ? previous
          : { key: `instant_${session?.user?.id ?? 'u'}_${Date.now()}`, amount: parsedAmount, cardId: selectedCardId };
      cashOutAttemptRef.current = attempt;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20000);
      let response: Response;
      try {
        response = await fetch(`${API_BASE_URL}/connect/instant-payout`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            amount: parsedAmount,
            currency: 'usd',
            idempotencyKey: attempt.key,
            debitCardId: selectedCardId,
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const code = typeof data?.code === 'string' ? data.code : undefined;
        // The server's sentence only with its code; anything else is a
        // gateway or provider error, not copy written for people.
        const err = new Error(
          code && typeof data?.error === 'string' ? data.error : 'Instant Cash Out failed. Please try again.'
        ) as Error & { code?: string; definitive?: boolean; outcomeUnknown?: boolean };
        err.code = code;
        // 4xx: refused, nothing moved. A 5xx with no code may have been handled.
        err.definitive = response.status < 500;
        err.outcomeUnknown = response.status >= 500 && !code;
        throw err;
      }
      if (!data) {
        // A 2xx whose body could not be read: it most likely went through.
        throw Object.assign(new Error('Cash out response could not be read'), { outcomeUnknown: true });
      }
      const payoutStatus = typeof data.status === 'string' ? data.status.toLowerCase() : null;
      if (payoutStatus && ['failed', 'canceled', 'cancelled'].includes(payoutStatus)) {
        // A 200 carrying a failed payout is not a success. A replay of an
        // already-failed one is final (a new key may try again); a fresh one
        // may still be settling, so it is checked again with the same key.
        throw Object.assign(new Error('This cash out did not go through. Check your payout details and try again.'), {
          code: 'payout_declined',
          definitive: data.duplicate === true,
          outcomeUnknown: data.duplicate !== true,
        });
      }

      cashOutAttemptRef.current = null;
      // A failed refresh does not undo the cash out, so it must not show as one.
      await refreshFromApi(session.access_token).catch(() => {});

      setCashOutResult({
        status: 'success',
        payoutId: data.payoutId ?? data.transferId ?? null,
        fellBackToStandard: !!data.fellBackToStandard,
      });
    } catch (error: any) {
      if (error?.definitive === true) cashOutAttemptRef.current = null;
      if (error?.name === 'AbortError' || error instanceof TypeError || error?.outcomeUnknown === true) {
        // Sent, but no answer: it may have gone through. The key is kept so
        // checking can't send it twice.
        setCashOutResult({ status: 'verifying' });
        return;
      }
      setCashOutResult({
        status: 'failure',
        errorCode: error?.code,
        errorMessage: error?.message ?? 'Something went wrong. Please try again.',
      });
    }
  };

  // Adding a debit card can only happen in Stripe's own hosted Express
  // Dashboard — see use-payout-methods.tsx for why.
  const handleOpenPayoutDashboard = async () => {
    console.log('[instant-cash-out-screen] Manage Payout Methods button pressed');
    if (isOpeningDashboard) return;
    setIsOpeningDashboard(true);
    try {
      const result = await payoutMethods.openPayoutDashboard();
      if (!result.ok) {
        console.error('[instant-cash-out-screen] openPayoutDashboard failed', result.error);
        Alert.alert("Something went wrong", result.error);
      } else {
        console.log('[instant-cash-out-screen] refreshing Connect eligibility after dashboard return');
        await eligibility.refresh();
      }
    } finally {
      setIsOpeningDashboard(false);
    }
  };

  const closeResult = () => {
    const wasSuccess = cashOutResult?.status === 'success';
    setCashOutResult(null);
    if (wasSuccess) {
      setAmount('');
      onComplete?.();
      onBack();
    }
  };
  // Android back does what the result's own button does.
  useTabInnerBack('wallet', closeResult, !!cashOutResult);

  if (cashOutResult?.status === 'verifying') {
    return (
      <WithdrawalVerifyingScreen
        method="instant"
        amount={parsedAmount || 0}
        destinationLabel={destinationLabel}
        onCheckStatus={() => performCashOut()}
        onDismiss={closeResult}
      />
    );
  }

  if (cashOutResult) {
    return (
      <WithdrawalResultScreen
        status={cashOutResult.status}
        method="instant"
        amount={parsedAmount || 0}
        netAmount={cashOutResult.fellBackToStandard ? undefined : estimatedNet}
        fee={cashOutResult.fellBackToStandard ? undefined : estimatedFee}
        destinationLabel={cashOutResult.fellBackToStandard ? undefined : destinationLabel}
        transferId={cashOutResult.payoutId}
        fellBackToStandard={cashOutResult.fellBackToStandard}
        errorCode={cashOutResult.errorCode}
        errorMessage={cashOutResult.errorMessage}
        onDismiss={closeResult}
        onRetry={cashOutResult.status === 'failure' ? () => performCashOut() : undefined}
        onManagePayoutMethods={cashOutResult.status === 'failure' ? handleOpenPayoutDashboard : undefined}
      />
    );
  }

  // Ordered, exact-reason eligibility checklist — never a generic failure.
  // "Payouts enabled" surfaces Stripe's own disabledReason/currently_due
  // requirement codes when present, instead of a generic "something may
  // need attention" — see use-connect-eligibility.tsx.
  const payoutsEnabledHint = eligibility.disabledReason
    ? `Stripe: ${describeStripeRestriction(eligibility.disabledReason)}`
    : eligibility.requirementsCurrentlyDue.length > 0
      ? `Stripe needs more information: ${eligibility.requirementsCurrentlyDue.join(', ')}`
      : 'Review your payout details — something may need attention.';

  const checklist: { label: string; met: boolean; hint?: string }[] = [
    { label: 'Instant Cash Out available', met: instantCashOutEnabled, hint: 'Instant Cash Out is temporarily unavailable. Please use a standard withdrawal.' },
    { label: 'Payout account connected', met: eligibility.connectedAccountExists === true, hint: 'Set up where your money goes from your Wallet.' },
    { label: 'Identity details submitted', met: eligibility.detailsSubmitted, hint: 'Finish submitting your identity details with Stripe.' },
    { label: 'Charges enabled', met: eligibility.chargesEnabled },
    { label: 'Payouts enabled', met: eligibility.payoutsEnabled, hint: payoutsEnabledHint },
    { label: 'Eligible debit card linked', met: hasInstantEligibleCard, hint: 'Add a debit card. Not every card supports Instant Cash Out.' },
    { label: 'Sufficient available balance', met: effectiveAvailable > 0 },
  ];

  return (
    <View style={s.container}>
      <View style={[s.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity onPress={onBack} style={s.backButton} accessibilityLabel="Go back" accessibilityRole="button">
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Instant Cash Out</Text>
        <View style={{ width: 40 }} />
      </View>

      <KeyboardAvoidingScreen style={s.body}>
        <KeyboardAwareScrollView contentContainerStyle={s.content}>
          <View style={s.balanceCard}>
            <Text style={s.balanceLabel}>Available for Instant Cash Out</Text>
            <Text style={s.balanceAmount}>{formatCurrency(effectiveAvailable)}</Text>
          </View>

        {loading ? (
          <ActivityIndicator size="small" color={theme.primary} style={{ marginVertical: 16 }} />
        ) : (
          <View style={s.section}>
            <Text style={s.sectionTitle}>Eligibility</Text>
            {checklist.map(item => (
              <View key={item.label} style={s.checklistRow}>
                <MaterialIcons
                  name={item.met ? 'check-circle' : 'radio-button-unchecked'}
                  size={20}
                  color={item.met ? theme.primaryLight : theme.textDisabled}
                />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text style={[s.checklistLabel, item.met && s.checklistLabelMet]}>{item.label}</Text>
                  {!item.met && item.hint ? <Text style={s.checklistHint}>{item.hint}</Text> : null}
                </View>
              </View>
            ))}
            {loadError ? <Text style={s.errorText}>{loadError}</Text> : null}
          </View>
        )}

        {hasInstantEligibleCard && (
          <View style={s.section}>
            <Text style={s.sectionTitle}>Send To</Text>
            {debitCards.filter(c => c.instantEligible).map(card => (
              <TouchableOpacity
                key={card.id}
                style={[s.cardRow, selectedCardId === card.id && s.cardRowSelected]}
                onPress={() => setSelectedCardId(card.id)}
                accessibilityRole="radio"
                accessibilityState={{ checked: selectedCardId === card.id }}
                accessibilityLabel={`${card.brand ?? 'Card'} ending in ${card.last4}`}
              >
                <MaterialIcons
                  name={selectedCardId === card.id ? 'radio-button-checked' : 'radio-button-unchecked'}
                  size={22}
                  color={selectedCardId === card.id ? theme.primaryLight : theme.textDisabled}
                />
                <Text style={s.cardRowText}>{card.brand ?? 'Card'} •••• {card.last4}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        {!loading && (
          <TouchableOpacity
            onPress={handleOpenPayoutDashboard}
            disabled={isOpeningDashboard}
            style={s.addCardButton}
            accessibilityRole="button"
            accessibilityLabel="Add a debit card"
          >
            {isOpeningDashboard ? (
              <ActivityIndicator size="small" color={theme.primary} />
            ) : (
              <>
                <MaterialIcons name="add" size={18} color={theme.primary} />
                <Text style={s.addCardButtonText}>Add a debit card</Text>
              </>
            )}
          </TouchableOpacity>
        )}

        <View style={s.section}>
          <Text style={s.sectionTitle}>Amount</Text>
          <View style={s.amountInputContainer}>
            <Text style={s.currencySymbol}>$</Text>
            <TextInput
              style={s.amountInput}
              value={amount}
              onChangeText={setAmount}
              placeholder="0.00"
              placeholderTextColor={theme.textDisabled}
              keyboardType="decimal-pad"
              accessibilityLabel="Cash out amount"
              editable={isFullyEligible === true}
            />
          </View>
          {parsedAmount > 0 && (
            <View style={s.feeRow}>
              <Text style={s.feeLabel}>Estimated fee</Text>
              <Text style={s.feeValue}>{formatCurrency(estimatedFee)}</Text>
            </View>
          )}
          {parsedAmount > 0 && (
            <View style={s.feeRow}>
              <Text style={s.feeLabelStrong}>You&apos;ll receive</Text>
              <Text style={s.feeValueStrong}>{formatCurrency(estimatedNet)}</Text>
            </View>
          )}
        </View>

          <View style={s.infoCard}>
            <MaterialIcons name="bolt" size={20} color={theme.primary} />
            <Text style={s.infoText}>
              Instant Cash Out typically arrives within minutes. A small fee applies —
              shown above before you confirm. Standard withdrawals to your bank account remain free.
            </Text>
          </View>
        </KeyboardAwareScrollView>

        <View style={[s.footer, { paddingBottom: getBottomNavBaseClearance(insets.bottom, 16) }]}>
          <TouchableOpacity
            onPress={handleCashOut}
            disabled={isCashOutDisabled}
            style={[s.cashOutButton, isCashOutDisabled && s.cashOutButtonDisabled]}
            accessibilityRole="button"
            accessibilityLabel={amount ? `Cash out ${formatCurrency(parsedAmount)} instantly` : 'Cash out instantly'}
            accessibilityState={{ disabled: isCashOutDisabled }}
          >
            <Text style={s.cashOutButtonText}>
              {amount ? `Cash Out ${formatCurrency(parsedAmount)}` : 'Cash Out Instantly'}
            </Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingScreen>

      <WithdrawalConfirmSheet
        visible={showConfirmSheet}
        method="instant"
        amount={parsedAmount || 0}
        fee={estimatedFee}
        netAmount={estimatedNet}
        destinationLabel={destinationLabel}
        estimatedArrival="Usually within minutes"
        isSubmitting={false}
        onConfirm={() => {
          setShowConfirmSheet(false);
          performCashOut();
        }}
        onCancel={() => setShowConfirmSheet(false)}
      />
    </View>
  );
}

function makeStyles(t: AppTheme) { return StyleSheet.create({
  container: { flex: 1, backgroundColor: t.background },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 8,
  },
  backButton: { padding: 8 },
  headerTitle: { fontSize: 18, fontWeight: '600', color: t.text },
  body: { flex: 1 },
  content: { padding: 16 },
  balanceCard: {
    backgroundColor: t.surface, borderRadius: 16, padding: 14, marginBottom: 12, alignItems: 'center',
  },
  balanceLabel: { fontSize: 13, color: t.textSecondary, marginBottom: 2 },
  balanceAmount: { fontSize: 28, fontWeight: 'bold', color: t.text },
  section: { marginBottom: 16 },
  sectionTitle: { fontSize: 15, fontWeight: '600', color: t.text, marginBottom: 8 },
  checklistRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 10 },
  checklistLabel: { fontSize: 14, color: t.textSecondary },
  checklistLabelMet: { color: t.text },
  checklistHint: { fontSize: 12, color: t.textDisabled, marginTop: 2 },
  errorText: { fontSize: 13, color: t.errorText, marginTop: 4 },
  cardRow: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: t.surfaceSecondary,
    borderRadius: 12, padding: 12, marginBottom: 8, borderWidth: 2, borderColor: 'transparent',
  },
  cardRowSelected: { borderColor: t.primary, backgroundColor: t.surface },
  cardRowText: { marginLeft: 10, fontSize: 15, fontWeight: '600', color: t.text },
  addCardButton: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start',
    marginBottom: 16, paddingVertical: 6,
  },
  addCardButtonText: { marginLeft: 6, fontSize: 14, fontWeight: '600', color: t.primaryLight },
  amountInputContainer: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: t.surfaceSecondary,
    borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10, marginBottom: 8,
  },
  currencySymbol: { fontSize: 20, fontWeight: '600', color: t.text, marginRight: 8 },
  amountInput: { flex: 1, fontSize: 20, fontWeight: '600', color: t.text },
  feeRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  feeLabel: { fontSize: 13, color: t.textSecondary },
  feeValue: { fontSize: 13, color: t.textSecondary },
  feeLabelStrong: { fontSize: 14, fontWeight: '600', color: t.text },
  feeValueStrong: { fontSize: 14, fontWeight: '700', color: t.primaryLight },
  infoCard: {
    flexDirection: 'row', backgroundColor: t.surface, borderRadius: 12, padding: 12, marginBottom: 24,
  },
  infoText: { flex: 1, fontSize: 13, color: t.textSecondary, marginLeft: 8, lineHeight: 18 },
  footer: { padding: 16 },
  cashOutButton: {
    flexDirection: 'row', justifyContent: 'center', alignItems: 'center',
    backgroundColor: t.primary, borderRadius: 12, paddingVertical: 16,
    shadowColor: '#008E2A', shadowOpacity: 0.3, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 3,
  },
  cashOutButtonDisabled: { opacity: 0.5 },
  cashOutButtonText: { fontSize: 16, fontWeight: '600', color: '#ffffff' },
}); }
