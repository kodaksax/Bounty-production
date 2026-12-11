// app/admin/money.tsx - the Money section (Admin Operations Audit 2026-12-01:
// FIN-12, FIN-14, FIN-15, FIN-08; release proof from FIN-05).
//
// Read-only. Five tabs over the admin_money_* RPCs:
//   Held                one row per bounty where money is held, days held, and a
//                       "Needs refund decision" label (label only: refunds are a
//                       separate, gated piece of work, FIN-01/FIN-07).
//   Releases & payouts  releases with fee and proof; payouts to the bank with
//                       Stripe ids and status. A payout row opens Withdrawal
//                       recovery with its ids filled in (the server functions and
//                       their idempotency keys are unchanged).
//   Funding             wallet deposits and card payments, Radar risk, and
//                       "refunded in Stripe, not in our ledger".
//   Disputes            amount and age.
//   Reconciliation      the existing findings section (OBS-01 / FIN-09).
// Plus a liquidity tile (Stripe available vs wallet balances) and a fee tile
// (fee rate on the last 20 releases). Every list exports to CSV.
//
// A read that fails says "Couldn't check <source>", never 0.
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Linking, RefreshControl, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import {
  AdminBadge,
  AdminButton,
  AdminEmpty,
  AdminErrorBanner,
  AdminFilterChips,
  AdminLoading,
  AdminMetricTile,
  AdminPanel,
  AdminScreen,
  AdminSection,
  formatDateTime,
  formatMoney,
  formatRelative,
  shortId,
} from '../../components/admin/AdminUI';
import { errorMessage, useAdminSheet } from '../../components/admin/ConfirmSheet';
import { ReconciliationFindingsSection } from '../../components/admin/ReconciliationFindingsSection';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  MONEY_CLASSES,
  MONEY_CLASS_LABELS,
  MONEY_TABS,
  MONEY_TAB_LABELS,
  exportCsv,
  feeRateLabel,
  heldReasonLabel,
  moneyClient,
  stripeLink,
  toCsv,
  type CsvColumn,
  type DisputeRow,
  type FundingRow,
  type HeldRow,
  type MoneyClass,
  type MoneySummary,
  type MoneyTab,
  type PayoutRow,
  type Read,
  type ReleaseRow,
} from '../../lib/admin/moneyClient';
import { ROUTES } from '../../lib/routes';

type Lists = {
  held?: Read<HeldRow[]>;
  releases?: Read<ReleaseRow[]>;
  payouts?: Read<PayoutRow[]>;
  funding?: Read<FundingRow[]>;
  disputes?: Read<DisputeRow[]>;
};

const isTab = (v: unknown): v is MoneyTab => typeof v === 'string' && (MONEY_TABS as readonly string[]).includes(v);
const isClass = (v: unknown): v is MoneyClass =>
  typeof v === 'string' && (MONEY_CLASSES as readonly string[]).includes(v);

export default function AdminMoneyScreen() {
  const router = useRouter();
  const sheet = useAdminSheet();
  const params = useLocalSearchParams<{ tab?: string; class?: string }>();
  const [tab, setTab] = useState<MoneyTab>(isTab(params.tab) ? params.tab : 'held');
  const [cls, setCls] = useState<MoneyClass>(isClass(params.class) ? params.class : 'external');
  const [summary, setSummary] = useState<Read<MoneySummary> | null>(null);
  const [lists, setLists] = useState<Lists>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      if (mode === 'refresh') setRefreshing(true);
      else setLoading(true);
      const s = moneyClient.summary(cls);
      let next: Lists = {};
      if (tab === 'held') next = { held: await moneyClient.held(cls) };
      else if (tab === 'releases') {
        const [releases, payouts] = await Promise.all([moneyClient.releases(cls), moneyClient.payouts(cls)]);
        next = { releases, payouts };
      } else if (tab === 'funding') next = { funding: await moneyClient.funding(cls) };
      else if (tab === 'disputes') next = { disputes: await moneyClient.disputes(cls) };
      setSummary(await s);
      setLists(next);
      if (mode === 'refresh') setReloadKey((k) => k + 1);
      setLoading(false);
      setRefreshing(false);
    },
    [cls, tab]
  );

  useEffect(() => {
    load();
  }, [load]);

  const openStripe = useCallback(
    async (url: string | null) => {
      if (!url) return;
      try {
        await Linking.openURL(url);
      } catch (err) {
        sheet.notify({ tone: 'error', title: "Couldn't open Stripe", message: errorMessage(err, url) });
      }
    },
    [sheet]
  );

  const download = useCallback(
    async <T,>(name: string, rows: readonly T[], columns: readonly CsvColumn<T>[]) => {
      try {
        const stamp = new Date().toISOString().slice(0, 10);
        await exportCsv(`bounty-money-${name}-${cls}-${stamp}.csv`, toCsv(rows, columns));
      } catch (err) {
        sheet.notify({ tone: 'error', title: "Couldn't export", message: errorMessage(err, 'Export failed.') });
      }
    },
    [cls, sheet]
  );

  return (
    <AdminScreen>
      <AdminHeader title="Money" subtitle={MONEY_CLASS_LABELS[cls]} showBack backFallback={ROUTES.ADMIN.INDEX} />
      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: 64 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load('refresh')} />}
      >
        <AdminFilterChips options={MONEY_CLASSES} value={cls} onChange={setCls} labelFor={(c) => MONEY_CLASS_LABELS[c]} />
        <SummaryTiles summary={summary} onHeld={() => setTab('held')} onFee={() => setTab('releases')} />
        <AdminFilterChips options={MONEY_TABS} value={tab} onChange={setTab} labelFor={(t) => MONEY_TAB_LABELS[t]} />

        {tab === 'reconciliation' ? (
          <ReconciliationFindingsSection reloadKey={reloadKey} />
        ) : loading ? (
          <AdminLoading label="Loading money…" />
        ) : tab === 'held' ? (
          <HeldTab
            read={lists.held}
            onOpenBounty={(id) => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(id) as never)}
            openStripe={openStripe}
            onExport={(rows) => download('held', rows, HELD_CSV)}
          />
        ) : tab === 'releases' ? (
          <ReleasesTab
            releases={lists.releases}
            payouts={lists.payouts}
            onOpenBounty={(id) => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(id) as never)}
            onRecover={(row, action) =>
              router.push({
                pathname: ROUTES.ADMIN.WITHDRAWAL_RECOVERY,
                params: { action, transactionId: row.transactionId, userId: row.userId ?? '' },
              } as never)
            }
            openStripe={openStripe}
            onExportReleases={(rows) => download('releases', rows, RELEASE_CSV)}
            onExportPayouts={(rows) => download('payouts', rows, PAYOUT_CSV)}
          />
        ) : tab === 'funding' ? (
          <FundingTab read={lists.funding} openStripe={openStripe} onExport={(rows) => download('funding', rows, FUNDING_CSV)} />
        ) : (
          <DisputesTab
            read={lists.disputes}
            onOpenBounty={(id) => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(id) as never)}
            openStripe={openStripe}
            onExport={(rows) => download('disputes', rows, DISPUTE_CSV)}
          />
        )}
      </ScrollView>
    </AdminScreen>
  );
}

// ─── tiles ────────────────────────────────────────────────────────────────

function SummaryTiles({ summary, onHeld, onFee }: { summary: Read<MoneySummary> | null; onHeld: () => void; onFee: () => void }) {
  if (!summary) return null;
  if (!summary.ok) {
    return <AdminErrorBanner message={`Couldn't check the money summary: ${summary.error}`} />;
  }
  const { held, liquidity, fee } = summary.data;
  // Active customer balances are what could be cashed out; suspended, banned or
  // frozen accounts are shown apart ("held back") and don't turn the tile red.
  const customers = liquidity.ok ? liquidity.data.wallets.external?.balance ?? 0 : 0;
  const stripe = liquidity.ok ? liquidity.data.stripe : null;
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 12 }}>
      <View style={{ flexBasis: '31%', flexGrow: 1 }}>
        <AdminMetricTile
          label="Held now"
          icon="lock"
          value={held.ok ? formatMoney(held.data.total) : ''}
          unavailable={held.ok ? undefined : 'held money'}
          secondary={held.ok ? `${held.data.bounties} jobs` : undefined}
          tone={held.ok && held.data.total > 0 ? 'warning' : 'neutral'}
          onPress={onHeld}
          hint="Same number as the dashboard"
        />
      </View>
      <View style={{ flexBasis: '31%', flexGrow: 1 }}>
        <AdminMetricTile
          label="Stripe available vs wallets"
          icon="account-balance"
          value={stripe ? formatMoney(stripe.available) : ''}
          unavailable={
            !liquidity.ok ? 'liquidity' : stripe ? undefined : `Stripe balance (${liquidity.data.stripeError ?? 'no snapshot'})`
          }
          secondary={liquidity.ok ? `customers hold ${formatMoney(customers)}` : undefined}
          tone={stripe && stripe.available < customers ? 'error' : 'neutral'}
          hint={
            liquidity.ok
              ? [
                  stripe ? `pending ${formatMoney(stripe.pending)} · read ${formatRelative(stripe.capturedAt)}` : null,
                  `held back ${formatMoney(liquidity.data.wallets.external_restricted?.balance ?? 0)}`,
                  `internal ${formatMoney(liquidity.data.wallets.internal?.balance ?? 0)}`,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        />
      </View>
      <View style={{ flexBasis: '31%', flexGrow: 1 }}>
        <AdminMetricTile
          label={fee.ok ? `Fee on last ${fee.data.checked} releases` : 'Fee check'}
          icon="percent"
          value={fee.ok ? `${fee.data.atExpected} of ${fee.data.checked} at ${feeRateLabel(fee.data.expectedRate)}` : ''}
          unavailable={fee.ok ? undefined : 'fee rates'}
          secondary={
            fee.ok && fee.data.checked > 0
              ? fee.data.minRate === fee.data.maxRate
                ? `all ${feeRateLabel(fee.data.minRate)}`
                : `${feeRateLabel(fee.data.minRate)}–${feeRateLabel(fee.data.maxRate)}`
              : undefined
          }
          tone={fee.ok && fee.data.atExpected < fee.data.checked ? 'error' : fee.ok ? 'success' : 'neutral'}
          hint={
            fee.ok && fee.data.checked > fee.data.atExpected
              ? `${fee.data.below} below · ${fee.data.above} above · ${fee.data.missing} missing`
              : undefined
          }
          onPress={onFee}
        />
      </View>
    </View>
  );
}

// ─── shared bits ──────────────────────────────────────────────────────────

function ReadState<T>({ read, source, children }: { read?: Read<T[]>; source: string; children: (rows: T[]) => React.ReactNode }) {
  if (!read) return null;
  if (!read.ok) return <AdminErrorBanner message={`Couldn't check ${source}: ${read.error}`} />;
  return <>{children(read.data)}</>;
}

function Line({ children, muted }: { children: React.ReactNode; muted?: boolean }) {
  const { theme } = useAppTheme();
  return (
    <Text style={{ fontSize: muted ? 12 : 14, color: muted ? theme.textSecondary : theme.text, lineHeight: muted ? 17 : 20 }}>
      {children}
    </Text>
  );
}

function StripeRef({ id, account, openStripe }: { id: string | null; account?: string | null; openStripe: (u: string | null) => void }) {
  const { theme } = useAppTheme();
  if (!id) return null;
  const url = stripeLink(id, { account });
  return url ? (
    <TouchableOpacity onPress={() => openStripe(url)} accessibilityRole="link" accessibilityLabel={`Open ${id} in Stripe`}>
      <Text style={{ fontSize: 12, color: theme.primary, fontFamily: 'monospace' }}>{id} ↗</Text>
    </TouchableOpacity>
  ) : (
    <Text style={{ fontSize: 12, color: theme.textSecondary, fontFamily: 'monospace' }}>{id}</Text>
  );
}

function Row({ children, onPress }: { children: React.ReactNode; onPress?: () => void }) {
  return (
    <AdminPanel onPress={onPress} style={{ marginBottom: 8, gap: 4 }}>
      {children}
    </AdminPanel>
  );
}

function ExportButton({ onPress, disabled }: { onPress: () => void; disabled?: boolean }) {
  return <AdminButton label="CSV" icon="file-download" variant="secondary" onPress={onPress} disabled={disabled} />;
}

const who = (name: string | null, id: string | null) => (name ? `@${name}` : id ? `${shortId(id)} (no name)` : 'nobody');

// ─── Held ─────────────────────────────────────────────────────────────────

function HeldTab({
  read,
  onOpenBounty,
  openStripe,
  onExport,
}: {
  read?: Read<HeldRow[]>;
  onOpenBounty: (id: string) => void;
  openStripe: (u: string | null) => void;
  onExport: (rows: HeldRow[]) => void;
}) {
  return (
    <ReadState read={read} source="held money">
      {(rows) => {
        const total = rows.reduce((s, r) => s + r.held, 0);
        return (
          <AdminSection
            title={`${rows.length} jobs · ${formatMoney(total)} held`}
            subtitle="Money taken for a job and not yet released or refunded. Oldest money first within each amount."
            action={<ExportButton onPress={() => onExport(rows)} disabled={rows.length === 0} />}
          >
            {rows.length === 0 ? <AdminEmpty title="No money held" /> : null}
            {rows.map((r) => (
              <Row key={r.bountyId} onPress={() => onOpenBounty(r.bountyId)}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
                  <Line>{r.title ?? shortId(r.bountyId)}</Line>
                  <Line>{formatMoney(r.held)}</Line>
                </View>
                <Line muted>
                  {heldReasonLabel(r.reason)} · {r.daysHeld == null ? 'held since unknown' : `held ${r.daysHeld} day${r.daysHeld === 1 ? '' : 's'}`} · job{' '}
                  {r.bountyStatus.replace(/_/g, ' ')}
                </Line>
                <Line muted>
                  Poster {who(r.posterName, r.posterId)} · helper {who(r.helperName, r.helperId)} · {r.architecture === 'v1' ? 'wallet' : 'card'} ({r.architecture})
                </Line>
                {r.needsRefundDecision ? (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <AdminBadge label="Needs refund decision" tone="error" icon="gavel" />
                    {r.refundDecisionReason ? <Line muted>{r.refundDecisionReason}</Line> : null}
                  </View>
                ) : null}
                <StripeRef id={r.stripePaymentIntentId ?? r.stripeChargeId} openStripe={openStripe} />
              </Row>
            ))}
          </AdminSection>
        );
      }}
    </ReadState>
  );
}

// ─── Releases & payouts ───────────────────────────────────────────────────

type RecoveryAction = 'force_retry' | 'mark_settled' | 'reverse_transfer' | 'adjust';

function ReleasesTab({
  releases,
  payouts,
  onOpenBounty,
  onRecover,
  openStripe,
  onExportReleases,
  onExportPayouts,
}: {
  releases?: Read<ReleaseRow[]>;
  payouts?: Read<PayoutRow[]>;
  onOpenBounty: (id: string) => void;
  onRecover: (row: PayoutRow, action: RecoveryAction) => void;
  openStripe: (u: string | null) => void;
  onExportReleases: (rows: ReleaseRow[]) => void;
  onExportPayouts: (rows: PayoutRow[]) => void;
}) {
  return (
    <>
      <ReadState read={payouts} source="payouts">
        {(rows) => (
          <AdminSection
            title="Payouts to the bank"
            subtitle="Withdrawals. Failed and pending first. Actions open Withdrawal recovery with this row filled in."
            action={<ExportButton onPress={() => onExportPayouts(rows)} disabled={rows.length === 0} />}
          >
            {rows.length === 0 ? <AdminEmpty title="No payouts" /> : null}
            {rows.map((r) => (
              <Row key={r.transactionId}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
                  <Line>{who(r.userName, r.userId)}</Line>
                  <Line>{formatMoney(r.amount)}</Line>
                </View>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  <AdminBadge label={r.status.replace(/_/g, ' ')} tone={payoutTone(r)} />
                  {r.stripePayoutStatus ? <AdminBadge label={`bank: ${r.stripePayoutStatus.replace(/_/g, ' ')}`} tone={r.stripePayoutStatus === 'paid' ? 'success' : 'neutral'} /> : null}
                  {r.settlementState ? <AdminBadge label={r.settlementState.replace(/_/g, ' ')} /> : null}
                  {r.openFindings > 0 ? <AdminBadge label={`${r.openFindings} open finding${r.openFindings === 1 ? '' : 's'}`} tone="warning" /> : null}
                </View>
                <Line muted>
                  {formatDateTime(r.createdAt)} · {r.payoutMethod ?? 'standard'}
                  {r.failureCode ? ` · failure: ${r.failureCode}` : ''}
                  {r.transferStatus ? ` · transfer ${r.transferStatus.replace(/_/g, ' ')}` : ''}
                  {r.retryCount ? ` · ${r.retryCount} retr${r.retryCount === 1 ? 'y' : 'ies'}` : ''}
                </Line>
                <Line muted>
                  Balance now {r.balanceNow == null ? "couldn't check" : formatMoney(r.balanceNow)}
                  {r.accountStatus && r.accountStatus !== 'active' ? ` · account ${r.accountStatus}` : ''}
                  {r.balanceFrozen ? ' · balance frozen' : ''}
                </Line>
                <StripeRef id={r.stripeTransferId} openStripe={openStripe} />
                <StripeRef id={r.stripePayoutId} account={r.stripeConnectAccountId} openStripe={openStripe} />
                {r.canForceRetry || r.canMarkSettled || r.canReverseTransfer ? (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                    {r.canForceRetry ? <AdminButton label="Retry payout…" icon="replay" variant="secondary" onPress={() => onRecover(r, 'force_retry')} /> : null}
                    {r.canMarkSettled ? <AdminButton label="Paid outside the app…" icon="task-alt" variant="secondary" onPress={() => onRecover(r, 'mark_settled')} /> : null}
                    {r.canReverseTransfer ? <AdminButton label="Reverse transfer…" icon="undo" variant="secondary" onPress={() => onRecover(r, 'reverse_transfer')} /> : null}
                  </View>
                ) : null}
              </Row>
            ))}
          </AdminSection>
        )}
      </ReadState>

      <ReadState read={releases} source="releases">
        {(rows) => (
          <AdminSection
            title="Releases to helpers"
            subtitle="Proven = a completed wallet release (wallet jobs) or a transfer Stripe confirmed and hasn't reversed (card jobs)."
            action={<ExportButton onPress={() => onExportReleases(rows)} disabled={rows.length === 0} />}
          >
            {rows.length === 0 ? <AdminEmpty title="No releases" /> : null}
            {rows.map((r) => (
              <Row key={`${r.architecture}-${r.rowId}`} onPress={r.bountyId ? () => onOpenBounty(r.bountyId!) : undefined}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
                  <Line>{r.title ?? (r.bountyId ? shortId(r.bountyId) : 'Job deleted')}</Line>
                  <Line>{formatMoney(r.net)} released</Line>
                </View>
                <Line muted>
                  {r.gross == null ? '' : `${formatMoney(r.gross)} job · `}fee {r.fee == null ? 'not recorded' : formatMoney(r.fee)} ({feeRateLabel(r.feeRate)}) · to{' '}
                  {who(r.helperName, r.helperId)} · {formatDateTime(r.createdAt)}
                </Line>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  <AdminBadge
                    label={r.releaseVerified ? (r.releaseProof === 'stripe_transfer' ? 'Proven · Stripe transfer' : 'Proven · wallet release') : 'Not proven'}
                    tone={r.releaseVerified ? 'success' : 'warning'}
                  />
                  <AdminBadge label={`${r.architecture === 'v1' ? 'wallet' : 'card'} · ${r.status.replace(/_/g, ' ')}`} />
                  {r.settlementState ? <AdminBadge label={r.settlementState.replace(/_/g, ' ')} /> : null}
                  {r.feeExpected === false ? <AdminBadge label="Fee not 8%" tone="error" /> : null}
                  {r.helperCashedOut === true ? <AdminBadge label="Helper cashed out" tone="success" /> : null}
                  {r.failureCode ? <AdminBadge label={`failure: ${r.failureCode}`} tone="error" /> : null}
                </View>
                <StripeRef id={r.stripeTransferId} openStripe={openStripe} />
              </Row>
            ))}
          </AdminSection>
        )}
      </ReadState>
    </>
  );
}

function payoutTone(r: PayoutRow): 'success' | 'warning' | 'error' | 'neutral' {
  if (r.status === 'failed') return 'error';
  if (r.status === 'pending') return 'warning';
  if (r.status === 'completed') return 'success';
  return 'neutral';
}

// ─── Funding ──────────────────────────────────────────────────────────────

const SOURCE_LABELS: Record<string, string> = {
  wallet_deposit: 'Wallet top-up',
  card_payment_v2: 'Card payment for a job (v2)',
  card_payment_v3: 'Card payment for a job (v3)',
};

function FundingTab({ read, openStripe, onExport }: { read?: Read<FundingRow[]>; openStripe: (u: string | null) => void; onExport: (rows: FundingRow[]) => void }) {
  return (
    <ReadState read={read} source="funding">
      {(rows) => (
        <AdminSection
          title="Money in"
          subtitle="Top-ups and card payments, newest first, with Stripe Radar's risk where it was recorded."
          action={<ExportButton onPress={() => onExport(rows)} disabled={rows.length === 0} />}
        >
          {rows.length === 0 ? <AdminEmpty title="No funding" /> : null}
          {rows.map((r) => (
            <Row key={`${r.source}-${r.rowId}`}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
                <Line>{who(r.userName, r.userId)}</Line>
                <Line>{formatMoney(r.amount)}</Line>
              </View>
              <Line muted>
                {SOURCE_LABELS[r.source] ?? r.source} · {r.status.replace(/_/g, ' ')} · {formatDateTime(r.createdAt)}
              </Line>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                <AdminBadge
                  label={r.radarRiskLevel ? `Radar: ${r.radarRiskLevel.replace(/_/g, ' ')}${r.radarRiskScore != null ? ` (${r.radarRiskScore})` : ''}` : 'Radar: not recorded'}
                  tone={r.radarRiskLevel === 'highest' ? 'error' : r.radarRiskLevel === 'elevated' ? 'warning' : 'neutral'}
                />
                {r.refundedInStripe && !r.refundedInLedger && r.source === 'wallet_deposit' ? (
                  <AdminBadge label="Refunded in Stripe, not in our ledger" tone="error" />
                ) : r.refundedInStripe ? (
                  <AdminBadge label="Refunded" />
                ) : null}
              </View>
              <StripeRef id={r.stripePaymentIntentId ?? r.stripeChargeId} openStripe={openStripe} />
            </Row>
          ))}
        </AdminSection>
      )}
    </ReadState>
  );
}

// ─── Disputes ─────────────────────────────────────────────────────────────

function DisputesTab({
  read,
  onOpenBounty,
  openStripe,
  onExport,
}: {
  read?: Read<DisputeRow[]>;
  onOpenBounty: (id: string) => void;
  openStripe: (u: string | null) => void;
  onExport: (rows: DisputeRow[]) => void;
}) {
  return (
    <ReadState read={read} source="disputes">
      {(rows) => (
        <AdminSection
          title={`${rows.filter((r) => r.isOpen).length} open`}
          subtitle="Job disputes (amount held) and card chargebacks, open first."
          action={<ExportButton onPress={() => onExport(rows)} disabled={rows.length === 0} />}
        >
          {rows.length === 0 ? <AdminEmpty title="No disputes" /> : null}
          {rows.map((r) => (
            <Row key={`${r.source}-${r.disputeId}`} onPress={r.bountyId ? () => onOpenBounty(r.bountyId!) : undefined}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
                <Line>{r.title ?? (r.bountyId ? shortId(r.bountyId) : 'No job')}</Line>
                <Line>{r.amount == null ? '—' : formatMoney(r.amount)}</Line>
              </View>
              <Line muted>
                {r.source === 'job_dispute' ? 'Job dispute' : 'Card chargeback'} · {r.status.replace(/_/g, ' ')}
                {r.stage ? ` · ${r.stage.replace(/_/g, ' ')}` : ''} · {r.ageDays == null ? '' : `${r.ageDays} day${r.ageDays === 1 ? '' : 's'} ${r.isOpen ? 'open' : 'to resolve'}`}
              </Line>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                <AdminBadge label={r.isOpen ? 'Open' : 'Closed'} tone={r.isOpen ? 'warning' : 'neutral'} />
                {r.escalated ? <AdminBadge label="Escalated" tone="error" /> : null}
              </View>
              <StripeRef id={r.stripeDisputeId ?? r.stripePaymentIntentId} openStripe={openStripe} />
            </Row>
          ))}
        </AdminSection>
      )}
    </ReadState>
  );
}

// ─── CSV columns ──────────────────────────────────────────────────────────

const HELD_CSV: CsvColumn<HeldRow>[] = [
  { header: 'bounty_id', value: (r) => r.bountyId },
  { header: 'title', value: (r) => r.title },
  { header: 'class', value: (r) => r.cls },
  { header: 'job_status', value: (r) => r.bountyStatus },
  { header: 'held', value: (r) => r.held.toFixed(2) },
  { header: 'reason', value: (r) => r.reason },
  { header: 'architecture', value: (r) => r.architecture },
  { header: 'held_since', value: (r) => r.heldSince },
  { header: 'days_held', value: (r) => r.daysHeld },
  { header: 'needs_refund_decision', value: (r) => r.needsRefundDecision },
  { header: 'refund_decision_reason', value: (r) => r.refundDecisionReason },
  { header: 'poster', value: (r) => r.posterName ?? r.posterId },
  { header: 'helper', value: (r) => r.helperName ?? r.helperId },
  { header: 'stripe_payment_intent_id', value: (r) => r.stripePaymentIntentId },
  { header: 'stripe_charge_id', value: (r) => r.stripeChargeId },
];

const RELEASE_CSV: CsvColumn<ReleaseRow>[] = [
  { header: 'architecture', value: (r) => r.architecture },
  { header: 'row_id', value: (r) => r.rowId },
  { header: 'bounty_id', value: (r) => r.bountyId },
  { header: 'class', value: (r) => r.cls },
  { header: 'helper', value: (r) => r.helperName ?? r.helperId },
  { header: 'gross', value: (r) => r.gross },
  { header: 'fee', value: (r) => r.fee },
  { header: 'net', value: (r) => r.net },
  { header: 'fee_rate', value: (r) => r.feeRate },
  { header: 'fee_is_8_percent', value: (r) => r.feeExpected },
  { header: 'status', value: (r) => r.status },
  { header: 'settlement_state', value: (r) => r.settlementState },
  { header: 'stripe_transfer_id', value: (r) => r.stripeTransferId },
  { header: 'failure_code', value: (r) => r.failureCode },
  { header: 'release_proof', value: (r) => r.releaseProof },
  { header: 'release_verified', value: (r) => r.releaseVerified },
  { header: 'helper_cashed_out', value: (r) => r.helperCashedOut },
  { header: 'created_at', value: (r) => r.createdAt },
];

const PAYOUT_CSV: CsvColumn<PayoutRow>[] = [
  { header: 'transaction_id', value: (r) => r.transactionId },
  { header: 'user', value: (r) => r.userName ?? r.userId },
  { header: 'user_id', value: (r) => r.userId },
  { header: 'class', value: (r) => r.cls },
  { header: 'amount', value: (r) => r.amount.toFixed(2) },
  { header: 'status', value: (r) => r.status },
  { header: 'settlement_state', value: (r) => r.settlementState },
  { header: 'stripe_transfer_id', value: (r) => r.stripeTransferId },
  { header: 'stripe_payout_id', value: (r) => r.stripePayoutId },
  { header: 'stripe_payout_status', value: (r) => r.stripePayoutStatus },
  { header: 'failure_code', value: (r) => r.failureCode },
  { header: 'transfer_status', value: (r) => r.transferStatus },
  { header: 'retry_count', value: (r) => r.retryCount },
  { header: 'balance_now', value: (r) => r.balanceNow },
  { header: 'open_findings', value: (r) => r.openFindings },
  { header: 'created_at', value: (r) => r.createdAt },
];

const FUNDING_CSV: CsvColumn<FundingRow>[] = [
  { header: 'source', value: (r) => r.source },
  { header: 'row_id', value: (r) => r.rowId },
  { header: 'user', value: (r) => r.userName ?? r.userId },
  { header: 'bounty_id', value: (r) => r.bountyId },
  { header: 'class', value: (r) => r.cls },
  { header: 'amount', value: (r) => r.amount.toFixed(2) },
  { header: 'status', value: (r) => r.status },
  { header: 'stripe_payment_intent_id', value: (r) => r.stripePaymentIntentId },
  { header: 'stripe_charge_id', value: (r) => r.stripeChargeId },
  { header: 'stripe_refund_id', value: (r) => r.stripeRefundId },
  { header: 'refunded_in_stripe', value: (r) => r.refundedInStripe },
  { header: 'refunded_in_ledger', value: (r) => r.refundedInLedger },
  { header: 'radar_risk_level', value: (r) => r.radarRiskLevel },
  { header: 'radar_risk_score', value: (r) => r.radarRiskScore },
  { header: 'created_at', value: (r) => r.createdAt },
];

const DISPUTE_CSV: CsvColumn<DisputeRow>[] = [
  { header: 'source', value: (r) => r.source },
  { header: 'dispute_id', value: (r) => r.disputeId },
  { header: 'bounty_id', value: (r) => r.bountyId },
  { header: 'class', value: (r) => r.cls },
  { header: 'status', value: (r) => r.status },
  { header: 'stage', value: (r) => r.stage },
  { header: 'amount', value: (r) => r.amount },
  { header: 'opened_at', value: (r) => r.openedAt },
  { header: 'age_days', value: (r) => r.ageDays },
  { header: 'open', value: (r) => r.isOpen },
  { header: 'escalated', value: (r) => r.escalated },
  { header: 'stripe_dispute_id', value: (r) => r.stripeDisputeId },
  { header: 'resolved_at', value: (r) => r.resolvedAt },
];

