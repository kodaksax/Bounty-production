// app/admin/withdrawal-recovery.tsx - Admin withdrawal recovery tool
//
// Calls the admin-withdrawals Edge Function to (a) force-retry a
// permanently_failed withdrawal beyond the 3-attempt client cap, or
// (b) apply a manual balance credit/debit for CRITICAL/orphaned-
// reconciliation cases. Before this screen existed, every such case required
// an engineer running SQL directly against production — see
// docs/withdrawals/02-support-runbook.md.
//
// Every action is server-side audited (admin_action_log) regardless of
// outcome; this screen also shows the most recent entries so support can
// confirm an action actually happened without needing DB access.

import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../hooks/use-app-theme';
import type { AppTheme } from '../../lib/themes/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { AdminCard } from '../../components/admin/AdminCard';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../components/admin/ConfirmSheet';
import { adminDataClient } from '../../lib/admin/adminDataClient';
import { supabase } from '../../lib/supabase';
import { KeyboardAwareScrollView } from '../../components/ui/keyboard-avoiding';
import { useLocalSearchParams } from 'expo-router';
import {
  RECOVERY_ACTION_LABELS,
  isRecoveryAction,
  money,
  previewWithdrawal,
  resultingBalance,
  type WithdrawalPreview,
} from '../../lib/admin/withdrawalPreview';
import { v4 as uuidv4 } from 'uuid';

interface AdminActionLogEntry {
  id: string;
  admin_user_id: string;
  action_type:
    | 'force_retry_withdrawal'
    | 'manual_balance_adjustment'
    | 'mark_externally_settled_withdrawal'
    | 'reverse_stripe_transfer';
  target_user_id: string;
  target_transaction_id: string | null;
  amount: number | null;
  reason: string;
  result: 'success' | 'failure';
  created_at: string;
}

async function callAdminWithdrawals(body: Record<string, unknown>) {
  const { data: sessionData } = await supabase.auth.getSession();
  const accessToken = sessionData?.session?.access_token;
  const { data, error } = await supabase.functions.invoke('admin-withdrawals', {
    body,
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
  });
  if (error) throw new Error(error.message || 'Request failed');
  if (data?.error) throw new Error(data.error);
  return data;
}

export default function AdminWithdrawalRecoveryScreen() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [retryTransactionId, setRetryTransactionId] = useState('');
  const [retryReason, setRetryReason] = useState('');
  const [retrying, setRetrying] = useState(false);

  const [adjustUserId, setAdjustUserId] = useState('');
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustRelatedTx, setAdjustRelatedTx] = useState('');
  const [adjustBountyId, setAdjustBountyId] = useState('');
  // Off by default: an adjustment is spendable in the app only. Tick it only
  // for money the user earned (e.g. a release that never landed).
  const [adjustWithdrawable, setAdjustWithdrawable] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  // One idempotency key per intended adjustment. Re-submitting the same
  // user/amount/reason (e.g. after a timeout) reuses it, so the server replays
  // instead of crediting twice; editing any field starts a new one.
  const adjustmentKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const [settleTransactionId, setSettleTransactionId] = useState('');
  const [settleReason, setSettleReason] = useState('');
  const [settleNote, setSettleNote] = useState('');
  const [settleBalanceAdjustment, setSettleBalanceAdjustment] = useState('');
  const [settleConfirmed, setSettleConfirmed] = useState(false);
  const [settling, setSettling] = useState(false);

  const [reverseTransactionId, setReverseTransactionId] = useState('');
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);

  const [runningReconciliation, setRunningReconciliation] = useState(false);

  const [log, setLog] = useState<AdminActionLogEntry[]>([]);
  const sheet = useAdminSheet();

  // FIN-14: Money › Releases & payouts opens this screen with the row's ids,
  // so nothing is hand-typed. The fields stay editable; the server re-checks
  // every id and state.
  const params = useLocalSearchParams<{ action?: string; transactionId?: string; userId?: string }>();
  const [fromMoney, setFromMoney] = useState<{ action: string; preview: WithdrawalPreview | null } | null>(null);
  useEffect(() => {
    const action = params.action;
    const txId = typeof params.transactionId === 'string' ? params.transactionId : '';
    if (!isRecoveryAction(action) || (!txId && !params.userId)) return;
    if (action === 'force_retry') setRetryTransactionId(txId);
    if (action === 'mark_settled') setSettleTransactionId(txId);
    if (action === 'reverse_transfer') setReverseTransactionId(txId);
    if (action === 'adjust') {
      if (params.userId) setAdjustUserId(String(params.userId));
      if (txId) setAdjustRelatedTx(txId);
    }
    setFromMoney({ action: RECOVERY_ACTION_LABELS[action], preview: null });
    if (txId) {
      previewWithdrawal(txId).then((preview) =>
        setFromMoney({ action: RECOVERY_ACTION_LABELS[action], preview })
      );
    }
  }, [params.action, params.transactionId, params.userId]);

  /** Account, amount, balance now and after: the rows every withdrawal confirm shows. */
  const withdrawalRows = (
    preview: WithdrawalPreview,
    after: number | null,
    afterLabel = 'Balance after'
  ): SheetTargetRow[] => {
    const rows: SheetTargetRow[] = [
      { label: 'Account', value: preview.who },
      { label: 'Withdrawal', value: preview.transactionId, mono: true },
      { label: 'Amount', value: money(preview.amount) },
      { label: 'Status now', value: preview.status ?? "Couldn't check" },
      { label: 'Balance now', value: money(preview.balanceNow) },
      { label: afterLabel, value: money(after), tone: 'warning' },
    ];
    if (preview.problem) rows.push({ label: 'Check', value: preview.problem, tone: 'danger' });
    return rows;
  };
  const [loadingLog, setLoadingLog] = useState(false);

  const loadLog = useCallback(async () => {
    setLoadingLog(true);
    try {
      const data = await callAdminWithdrawals({ action: 'list_log', limit: 25 });
      setLog((data?.entries ?? []) as AdminActionLogEntry[]);
    } catch {
      // Non-fatal — the log is a convenience view, not required for the
      // actions above to function.
    } finally {
      setLoadingLog(false);
    }
  }, []);

  useEffect(() => {
    loadLog();
  }, [loadLog]);

  const missing = (message: string) =>
    sheet.notify({ tone: 'error', title: 'Missing information', message });

  const submitForceRetry = async () => {
    if (!retryTransactionId.trim() || !retryReason.trim()) {
      missing('Transaction ID and reason are both required.');
      return;
    }
    const retryPreview = await previewWithdrawal(retryTransactionId);
    const ok = await sheet.confirm({
      title: `Retry ${money(retryPreview.amount)} to ${retryPreview.who}?`,
      body: 'This bypasses the 3-attempt cap and attempts a real Stripe transfer using the helper’s current balance and payout destination. Only do this after confirming the underlying issue is resolved. The amount is taken from their balance first and put back if Stripe refuses.',
      target: [
        ...withdrawalRows(
          retryPreview,
          resultingBalance('force_retry', retryPreview.balanceNow, retryPreview.amount)
        ),
        { label: 'Reason', value: retryReason.trim() },
        { label: 'Result', value: 'A new Stripe transfer', tone: 'warning' },
      ],
      confirmLabel: 'Force retry',
      destructive: true,
      typedPhrase: 'RETRY',
    });
    if (!ok) return;
    setRetrying(true);
    try {
      const data = await callAdminWithdrawals({
        action: 'force_retry',
        transactionId: retryTransactionId.trim(),
        reason: retryReason.trim(),
      });
      sheet.notify({ tone: 'success', title: 'Retry submitted', message: `Transfer ${data.transferId} created.` });
      setRetryTransactionId('');
      setRetryReason('');
      loadLog();
    } catch (err) {
      sheet.notify({ tone: 'error', title: 'Retry failed', message: errorMessage(err, 'Unknown error') });
    } finally {
      setRetrying(false);
    }
  };

  const submitAdjustment = async () => {
    const amountNum = Number(adjustAmount);
    if (!adjustUserId.trim() || !adjustReason.trim() || !Number.isFinite(amountNum) || amountNum === 0) {
      missing('User ID, a non-zero amount, and a reason are all required. Use a negative amount to debit.');
      return;
    }
    const userId = adjustUserId.trim();
    // Name the account before money moves on it. If the read fails, say so;
    // the server still checks the id.
    let who = `${userId} (couldn't check name)`;
    let balanceNow = "Couldn't check";
    try {
      const profile = await adminDataClient.fetchAdminUserById(userId);
      if (profile) {
        who = `@${profile.username}`;
        balanceNow = `$${Number(profile.balance ?? 0).toFixed(2)}`;
      } else {
        who = `${userId} (no account found)`;
      }
    } catch {
      /* keep the "couldn't check" wording */
    }
    const credit = amountNum > 0;
    const magnitude = Math.abs(amountNum).toFixed(2);
    const target: SheetTargetRow[] = [
      { label: 'Account', value: who },
      { label: 'Account id', value: userId, mono: true },
      { label: 'Balance now', value: balanceNow },
      { label: credit ? 'Credit' : 'Debit', value: `$${magnitude}`, tone: credit ? 'success' : 'danger' },
      {
        label: 'Kind',
        value: adjustWithdrawable ? 'Can be cashed out' : 'Spend in the app only',
      },
    ];
    if (adjustRelatedTx.trim()) target.push({ label: 'Related transaction', value: adjustRelatedTx.trim(), mono: true });
    if (adjustBountyId.trim()) target.push({ label: 'Bounty', value: adjustBountyId.trim(), mono: true });
    target.push({ label: 'Reason', value: adjustReason.trim() });
    const ok = await sheet.confirm({
      title: 'Apply a manual balance adjustment?',
      body: `This will ${credit ? 'credit' : 'debit'} $${magnitude} on this balance immediately. It is a real, audited financial action.`,
      target,
      confirmLabel: credit ? `Credit $${magnitude}` : `Debit $${magnitude}`,
      destructive: true,
      // Typing the signed amount catches a wrong sign or a slipped digit.
      typedPhrase: credit ? magnitude : `-${magnitude}`,
    });
    if (!ok) return;
    setAdjusting(true);
    const fingerprint = [
      userId,
      amountNum,
      adjustReason.trim(),
      adjustRelatedTx.trim(),
      adjustBountyId.trim(),
      adjustWithdrawable,
    ].join('|');
    if (adjustmentKeyRef.current?.fingerprint !== fingerprint) {
      adjustmentKeyRef.current = { fingerprint, key: `admin-adj-${uuidv4()}` };
    }
    try {
      const data = await callAdminWithdrawals({
        action: 'manual_adjustment',
        userId,
        amount: amountNum,
        reason: adjustReason.trim(),
        relatedTransactionId: adjustRelatedTx.trim() || undefined,
        bountyId: adjustBountyId.trim() || undefined,
        idempotencyKey: adjustmentKeyRef.current.key,
        withdrawable: adjustWithdrawable,
      });
      adjustmentKeyRef.current = null;
      const balance = `$${Number(data.newBalance).toFixed(2)}`;
      sheet.notify(
        data.replayed
          ? {
              tone: 'info',
              title: 'Already applied',
              message: `This adjustment was already recorded, so it was not applied again. Balance: ${balance}`,
            }
          : { tone: 'success', title: 'Adjustment applied', message: `${who}: new balance ${balance}` }
      );
      setAdjustUserId('');
      setAdjustAmount('');
      setAdjustReason('');
      setAdjustRelatedTx('');
      setAdjustBountyId('');
      setAdjustWithdrawable(false);
      loadLog();
    } catch (err) {
      // The key is kept on purpose: retrying this same adjustment is safe.
      sheet.notify({
        tone: 'error',
        title: 'Adjustment not applied',
        message: `${errorMessage(err, 'Unknown error')}\n\nIf the request timed out it may still have gone through. Retrying this same adjustment is safe: it will not be applied twice.`,
      });
    } finally {
      setAdjusting(false);
    }
  };

  const submitMarkExternallySettled = async () => {
    if (!settleTransactionId.trim() || !settleReason.trim()) {
      missing('Transaction ID and reason are both required.');
      return;
    }
    if (!settleConfirmed) {
      sheet.notify({
        tone: 'error',
        title: 'Confirmation required',
        message:
          "Tick the box confirming you've checked in the Stripe Dashboard that no payout has landed for this withdrawal.",
      });
      return;
    }
    const adjustmentNum = settleBalanceAdjustment.trim() ? Number(settleBalanceAdjustment) : 0;
    if (settleBalanceAdjustment.trim() && !Number.isFinite(adjustmentNum)) {
      sheet.notify({
        tone: 'error',
        title: 'Invalid amount',
        message: 'Balance adjustment must be a number, or leave it blank for no adjustment.',
      });
      return;
    }
    const settlePreview = await previewWithdrawal(settleTransactionId);
    const ok = await sheet.confirm({
      title: `Mark ${money(settlePreview.amount)} to ${settlePreview.who} as paid outside the app?`,
      body: 'This permanently marks the withdrawal as paid outside the app (status: manually_paid). It will never be retried or refunded automatically. Only do this after confirming in Stripe that no payout has landed.',
      target: [
        ...withdrawalRows(
          settlePreview,
          resultingBalance('mark_settled', settlePreview.balanceNow, settlePreview.amount, adjustmentNum)
        ),
        { label: 'Becomes', value: 'manually_paid', tone: 'danger' },
        {
          label: 'Balance adjustment',
          value: adjustmentNum ? `${adjustmentNum > 0 ? '+' : '-'}$${Math.abs(adjustmentNum).toFixed(2)}` : 'None',
        },
        { label: 'Reason', value: settleReason.trim() },
      ],
      confirmLabel: 'Mark settled',
      destructive: true,
      typedPhrase: 'SETTLED',
    });
    if (!ok) return;
    setSettling(true);
    try {
      const data = await callAdminWithdrawals({
        action: 'mark_externally_settled',
        transactionId: settleTransactionId.trim(),
        reason: settleReason.trim(),
        note: settleNote.trim() || undefined,
        confirmedNoStripePayout: true,
        balanceAdjustment: adjustmentNum || undefined,
      });
      sheet.notify(
        data.alreadySettled
          ? { tone: 'info', title: 'Already settled', message: 'This transaction was already marked manually_paid. No changes made.' }
          : { tone: 'success', title: 'Marked as settled', message: `Transaction ${data.transactionId} is now manually_paid.` }
      );
      setSettleTransactionId('');
      setSettleReason('');
      setSettleNote('');
      setSettleBalanceAdjustment('');
      setSettleConfirmed(false);
      loadLog();
    } catch (err) {
      sheet.notify({ tone: 'error', title: "Couldn't mark as settled", message: errorMessage(err, 'Unknown error') });
    } finally {
      setSettling(false);
    }
  };

  const submitReverseTransfer = async () => {
    if (!reverseTransactionId.trim() || !reverseReason.trim()) {
      missing('Transaction ID and reason are both required.');
      return;
    }
    const reversePreview = await previewWithdrawal(reverseTransactionId);
    const ok = await sheet.confirm({
      title: `Pull ${money(reversePreview.amount)} back from ${reversePreview.who}’s Stripe balance?`,
      body: 'This pulls the funds back from the helper’s connected-account Stripe balance to the platform, preventing a future automatic payout. Only works on a transaction already marked manually_paid: use "Mark Withdrawal as Externally Settled" first. This is a real Stripe action that cannot be undone from here. Their in-app balance does not change.',
      target: [
        ...withdrawalRows(
          reversePreview,
          resultingBalance('reverse_transfer', reversePreview.balanceNow, reversePreview.amount),
          'In-app balance after'
        ),
        { label: 'Stripe transfer', value: reversePreview.stripeTransferId ?? 'none recorded', mono: true },
        { label: 'Money moves', value: 'Helper’s Stripe balance → platform', tone: 'danger' },
        { label: 'Reason', value: reverseReason.trim() },
      ],
      confirmLabel: 'Reverse transfer',
      destructive: true,
      typedPhrase: 'REVERSE',
    });
    if (!ok) return;
    setReversing(true);
    try {
      const data = await callAdminWithdrawals({
        action: 'reverse_transfer',
        transactionId: reverseTransactionId.trim(),
        reason: reverseReason.trim(),
      });
      sheet.notify(
        data.alreadyReversed
          ? { tone: 'info', title: 'Already reversed', message: 'This transfer was already reversed. No changes made.' }
          : { tone: 'success', title: 'Transfer reversed', message: `Reversal ${data.reversalId} created.` }
      );
      setReverseTransactionId('');
      setReverseReason('');
      loadLog();
    } catch (err) {
      sheet.notify({ tone: 'error', title: 'Reversal failed', message: errorMessage(err, 'Unknown error') });
    } finally {
      setReversing(false);
    }
  };

  const runReconciliationNow = async () => {
    setRunningReconciliation(true);
    try {
      const data = await callAdminWithdrawals({ action: 'run_reconciliation' });
      sheet.notify({
        tone: 'success',
        title: 'Reconciliation run complete',
        message: `${data.findingCountThisRun} new finding(s) this run. ${data.unacknowledgedFindings?.length ?? 0} total unacknowledged.`,
      });
    } catch (err) {
      sheet.notify({ tone: 'error', title: 'Reconciliation failed', message: errorMessage(err, 'Unknown error') });
    } finally {
      setRunningReconciliation(false);
    }
  };

  return (
    <View style={styles.container}>
      <AdminHeader title="Withdrawal Recovery" />
      <KeyboardAwareScrollView contentContainerStyle={styles.content}>
        {fromMoney ? (
          <AdminCard>
            <Text style={styles.sectionTitle}>From Money: {fromMoney.action}</Text>
            <Text style={styles.hint}>
              {fromMoney.preview
                ? `${fromMoney.preview.who} · ${money(fromMoney.preview.amount)} · status ${
                    fromMoney.preview.status ?? "couldn't check"
                  } · balance now ${money(fromMoney.preview.balanceNow)}${
                    fromMoney.preview.problem ? ` · ${fromMoney.preview.problem}` : ''
                  }`
                : 'Looking up the withdrawal…'}
            </Text>
            <Text style={styles.hint}>
              The ids are filled in below. Add a reason, then confirm: you will see the person,
              amount and resulting balance before anything runs.
            </Text>
          </AdminCard>
        ) : null}
        <Text style={styles.sectionTitle}>Force-Retry a Failed Withdrawal</Text>
        <AdminCard>
          <Text style={styles.hint}>
            For a withdrawal with status &apos;failed&apos; that has exhausted its 3 self-service
            retries (metadata.transfer_status = &apos;permanently_failed&apos;). Confirm the
            original failure cause is resolved before retrying.
          </Text>
          <TextInput
            style={styles.input}
            placeholder="wallet_transactions.id"
            placeholderTextColor={theme.textDisabled}
            value={retryTransactionId}
            onChangeText={setRetryTransactionId}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Reason (required, goes in the audit log)"
            placeholderTextColor={theme.textDisabled}
            value={retryReason}
            onChangeText={setRetryReason}
            multiline
          />
          <TouchableOpacity
            style={[styles.button, retrying && styles.buttonDisabled]}
            onPress={submitForceRetry}
            disabled={retrying}
          >
            {retrying ? (
              <ActivityIndicator color={theme.text} />
            ) : (
              <Text style={styles.buttonText}>Force Retry</Text>
            )}
          </TouchableOpacity>
        </AdminCard>

        <Text style={styles.sectionTitle}>Manual Balance Adjustment</Text>
        <AdminCard>
          <Text style={styles.hint}>
            For CRITICAL/orphaned-reconciliation cases only (e.g. a refund RPC failed after a
            failed transfer). Positive amount credits, negative debits. Writes a real
            &apos;admin_adjustment&apos; ledger row.
          </Text>
          <TextInput
            style={styles.input}
            placeholder="User ID (profiles.id)"
            placeholderTextColor={theme.textDisabled}
            value={adjustUserId}
            onChangeText={setAdjustUserId}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Amount, e.g. 38.00 or -38.00"
            placeholderTextColor={theme.textDisabled}
            value={adjustAmount}
            onChangeText={setAdjustAmount}
            keyboardType="numbers-and-punctuation"
          />
          <TextInput
            style={styles.input}
            placeholder="Related transaction ID (optional)"
            placeholderTextColor={theme.textDisabled}
            value={adjustRelatedTx}
            onChangeText={setAdjustRelatedTx}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Bounty ID (optional, shows on that bounty's money block)"
            placeholderTextColor={theme.textDisabled}
            value={adjustBountyId}
            onChangeText={setAdjustBountyId}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Reason (required, goes in the audit log)"
            placeholderTextColor={theme.textDisabled}
            value={adjustReason}
            onChangeText={setAdjustReason}
            multiline
          />
          <TouchableOpacity
            style={styles.checkboxRow}
            onPress={() => setAdjustWithdrawable(v => !v)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: adjustWithdrawable }}
          >
            <MaterialIcons
              name={adjustWithdrawable ? 'check-box' : 'check-box-outline-blank'}
              size={20}
              color={theme.primary}
            />
            <Text style={styles.checkboxLabel}>
              The user can cash this out (earned money). Leave unticked for money they can only
              spend in the app.
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.button, adjusting && styles.buttonDisabled]}
            onPress={submitAdjustment}
            disabled={adjusting}
          >
            {adjusting ? (
              <ActivityIndicator color={theme.text} />
            ) : (
              <Text style={styles.buttonText}>Apply Adjustment</Text>
            )}
          </TouchableOpacity>
        </AdminCard>

        <Text style={styles.sectionTitle}>Mark Withdrawal as Externally Settled</Text>
        <AdminCard>
          <Text style={styles.hint}>
            For a &apos;pending&apos; or &apos;failed&apos; withdrawal paid to the hunter outside
            the app (e.g. after confirming no Stripe payout landed). Sets status to
            &apos;manually_paid&apos; — this transaction will never be auto-retried or
            auto-refunded again, and stops being flagged by reconciliation. Only use after
            verifying directly in the Stripe Dashboard that no payout has landed for this
            withdrawal.
          </Text>
          <TextInput
            style={styles.input}
            placeholder="wallet_transactions.id"
            placeholderTextColor={theme.textDisabled}
            value={settleTransactionId}
            onChangeText={setSettleTransactionId}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Reason (required, goes in the audit log)"
            placeholderTextColor={theme.textDisabled}
            value={settleReason}
            onChangeText={setSettleReason}
            multiline
          />
          <TextInput
            style={styles.input}
            placeholder="Note (optional, e.g. how/when paid)"
            placeholderTextColor={theme.textDisabled}
            value={settleNote}
            onChangeText={setSettleNote}
            multiline
          />
          <TextInput
            style={styles.input}
            placeholder="Balance adjustment (optional — leave blank if balance is already correct)"
            placeholderTextColor={theme.textDisabled}
            value={settleBalanceAdjustment}
            onChangeText={setSettleBalanceAdjustment}
            keyboardType="numbers-and-punctuation"
          />
          <TouchableOpacity
            style={styles.checkboxRow}
            onPress={() => setSettleConfirmed(v => !v)}
          >
            <MaterialIcons
              name={settleConfirmed ? 'check-box' : 'check-box-outline-blank'}
              size={20}
              color={theme.primary}
            />
            <Text style={styles.checkboxLabel}>
              I&apos;ve verified in the Stripe Dashboard that no payout has landed for this withdrawal
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.button, settling && styles.buttonDisabled]}
            onPress={submitMarkExternallySettled}
            disabled={settling}
          >
            {settling ? (
              <ActivityIndicator color={theme.text} />
            ) : (
              <Text style={styles.buttonText}>Mark Settled</Text>
            )}
          </TouchableOpacity>
        </AdminCard>

        <Text style={styles.sectionTitle}>Reverse Stripe Transfer</Text>
        <AdminCard>
          <Text style={styles.hint}>
            Pulls the funds back from the hunter&apos;s connected-account Stripe balance to the
            platform, so Stripe&apos;s automatic payout schedule can never sweep it to their bank.
            Only works on a transaction already &apos;manually_paid&apos; — always use &quot;Mark
            Withdrawal as Externally Settled&quot; first. Doing this out of order risks resurrecting
            the balance via the transfer.reversed webhook.
          </Text>
          <TextInput
            style={styles.input}
            placeholder="wallet_transactions.id"
            placeholderTextColor={theme.textDisabled}
            value={reverseTransactionId}
            onChangeText={setReverseTransactionId}
            autoCapitalize="none"
          />
          <TextInput
            style={styles.input}
            placeholder="Reason (required, goes in the audit log)"
            placeholderTextColor={theme.textDisabled}
            value={reverseReason}
            onChangeText={setReverseReason}
            multiline
          />
          <TouchableOpacity
            style={[styles.button, reversing && styles.buttonDisabled]}
            onPress={submitReverseTransfer}
            disabled={reversing}
          >
            {reversing ? (
              <ActivityIndicator color={theme.text} />
            ) : (
              <Text style={styles.buttonText}>Reverse Transfer</Text>
            )}
          </TouchableOpacity>
        </AdminCard>

        <Text style={styles.sectionTitle}>Reconciliation</Text>
        <AdminCard>
          <Text style={styles.hint}>
            Runs the same checks as the daily scheduled job on demand (balance drift, stuck
            pending withdrawals, duplicates, orphaned transactions). Read-only — writes
            diagnostic findings rows only, never touches balances or Stripe.
          </Text>
          <TouchableOpacity
            style={[styles.button, runningReconciliation && styles.buttonDisabled]}
            onPress={runReconciliationNow}
            disabled={runningReconciliation}
          >
            {runningReconciliation ? (
              <ActivityIndicator color={theme.text} />
            ) : (
              <Text style={styles.buttonText}>Run Reconciliation Now</Text>
            )}
          </TouchableOpacity>
        </AdminCard>

        <View style={styles.logHeaderRow}>
          <Text style={styles.sectionTitle}>Recent Recovery Actions</Text>
          <TouchableOpacity onPress={loadLog}>
            <MaterialIcons name="refresh" size={22} color={theme.primary} />
          </TouchableOpacity>
        </View>
        {loadingLog && log.length === 0 ? (
          <ActivityIndicator color={theme.primary} style={{ marginTop: 12 }} />
        ) : log.length === 0 ? (
          <Text style={styles.hint}>No recovery actions recorded yet.</Text>
        ) : (
          log.map((entry) => (
            <AdminCard key={entry.id}>
              <View style={styles.logRow}>
                <Text style={styles.logAction}>{entry.action_type}</Text>
                <Text style={[styles.logResult, entry.result === 'failure' && styles.logResultFailure]}>
                  {entry.result}
                </Text>
              </View>
              <Text style={styles.logMeta}>user: {entry.target_user_id}</Text>
              {entry.amount != null && (
                <Text style={styles.logMeta}>amount: ${Number(entry.amount).toFixed(2)}</Text>
              )}
              <Text style={styles.logMeta}>reason: {entry.reason}</Text>
              <Text style={styles.logDate}>{new Date(entry.created_at).toLocaleString()}</Text>
            </AdminCard>
          ))
        )}
        <View style={{ height: 40 }} />
      </KeyboardAwareScrollView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.background },
  content: { padding: 16 },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: theme.text,
    marginTop: 8,
    marginBottom: 8,
  },
  hint: {
    fontSize: 12,
    color: theme.textSecondary,
    marginBottom: 12,
    lineHeight: 17,
  },
  input: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: theme.text,
    marginBottom: 10,
    fontSize: 14,
  },
  button: {
    backgroundColor: theme.primary,
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: theme.text, fontSize: 14, fontWeight: '700' },
  checkboxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
    gap: 8,
  },
  checkboxLabel: {
    color: theme.textSecondary,
    fontSize: 12,
    flex: 1,
    lineHeight: 16,
  },
  logHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  logRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  logAction: { color: theme.primaryLight, fontWeight: '700', fontSize: 13 },
  logResult: { color: theme.primaryLight, fontWeight: '700', fontSize: 13, textTransform: 'uppercase' },
  logResultFailure: { color: theme.error },
  logMeta: { color: theme.textSecondary, fontSize: 12, marginBottom: 2 },
  logDate: { color: theme.textDisabled, fontSize: 11, marginTop: 4, textAlign: 'right' },
});
