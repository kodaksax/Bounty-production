// app/admin/index.tsx - Admin Dashboard (operational overview)
//
// Every number on this screen comes from two server-side RPCs,
// admin_overview() and admin_completion_funnel() (Admin Operations Audit
// 2026-12-01: DATA-01/02/03/12/14, UX-06). The screen used to count profiles,
// bounties and wallet rows from the client: RLS limited profiles to the
// admin's own row, nothing separated internal/test accounts, held money was
// client arithmetic, and a failed read became 0 and an "all clear".
//
// Now:
//  - every tile states its window, and windows are UTC;
//  - external accounts are the headline, internal is a muted second number;
//  - a source that cannot be read says "Couldn't check <source>";
//  - the attention band is unresolved queues plus failures in the window, and
//    its empty state names every source it checked;
//  - all-time totals that drive no action (Bounties, Users, Transactions,
//    Escrow lifetime, the status breakdown) are gone.
//  - the Today inbox (admin_needs_attention, OPS-01) is summarised at the top;
//    the console opens on Today itself. Liquidity Board and Review Queue are
//    Today filters now.
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { AlertReportCard, ReportCard } from '../../components/admin/AlertReportCard';
import {
  AttentionBandView,
  CompletionFunnelPanel,
  OverviewTile,
} from '../../components/admin/AdminOverviewParts';
import {
  AdminError,
  AdminErrorBanner,
  AdminFilterChips,
  AdminLoading,
  AdminPanel,
  AdminScreen,
  AdminSection,
  formatMoney,
  withAlpha,
} from '../../components/admin/AdminUI';
import { QuickAccess } from '../../components/admin/QuickAccess';
import { useAppTheme } from '../../hooks/use-app-theme';
import { useAdminOverview } from '../../hooks/useAdminOverview';
import { useNeedsAttention } from '../../hooks/useNeedsAttention';
import {
  buildAttentionBand,
  formatUtcRange,
  metricValue,
  OVERVIEW_WINDOWS,
  resolveWindow,
  type AdminHeldMetric,
  type OverviewWindowId,
} from '../../lib/admin/adminOverviewClient';
import { useAdminPreferences } from '../../lib/admin/adminPreferences';
import {
  URGENCY_ORDER,
  URGENCY_TITLE,
  couldntCheckText,
  failedSources,
  groupByUrgency,
  inboxCount,
} from '../../lib/admin/needsAttentionClient';
import { ROUTES } from '../../lib/routes';

type IconName = keyof typeof MaterialIcons.glyphMap;

interface NavEntry {
  id: string;
  title: string;
  description: string;
  icon: IconName;
  route: string;
}

interface NavGroup {
  title: string;
  entries: NavEntry[];
}

/**
 * Information architecture for the console, grouped by operational
 * responsibility rather than by the order the screens happened to be built in.
 */
const NAV_GROUPS: NavGroup[] = [
  {
    title: 'Overview',
    entries: [
      {
        id: 'today',
        title: 'Today',
        description: 'Everything waiting on someone, grouped by how soon it matters',
        icon: 'inbox',
        route: ROUTES.ADMIN.TODAY,
      },
      {
        id: 'command-center',
        title: 'Command Center',
        description: 'Live marketplace flow, money integrity and the event feed',
        icon: 'insights',
        route: ROUTES.ADMIN.COMMAND_CENTER,
      },
      {
        id: 'anomalies',
        title: 'Financial Integrity',
        description: 'Completions, releases and payouts that do not reconcile',
        icon: 'rule',
        route: ROUTES.ADMIN.ANOMALIES,
      },
      {
        id: 'app-errors',
        title: 'App Errors',
        description: 'Failures people hit in the app, grouped, P0 first, with triage',
        icon: 'report-problem',
        route: ROUTES.ADMIN.APP_ERRORS,
      },
    ],
  },
  {
    title: 'Marketplace',
    entries: [
      {
        id: 'bounties',
        title: 'Bounties',
        description: 'Search, filter and moderate every posted bounty',
        icon: 'work',
        route: ROUTES.ADMIN.BOUNTIES,
      },
      {
        id: 'users',
        title: 'Users',
        description: 'Accounts, verification state and moderation actions',
        icon: 'people',
        route: ROUTES.ADMIN.USERS,
      },
      {
        id: 'blocked',
        title: 'Blocked Users',
        description: 'Block relationships between accounts',
        icon: 'block',
        route: ROUTES.ADMIN.BLOCKED_USERS,
      },
    ],
  },
  {
    title: 'Money',
    entries: [
      {
        id: 'release-reviews',
        title: 'Release Reviews',
        description: 'Payments held until someone approves or rejects them',
        icon: 'fact-check',
        route: ROUTES.ADMIN.RELEASE_REVIEWS,
      },
      {
        id: 'transactions',
        title: 'Transactions',
        description: 'The wallet ledger: escrow, releases, refunds, payouts',
        icon: 'account-balance',
        route: ROUTES.ADMIN.TRANSACTIONS,
      },
      {
        id: 'withdrawal-recovery',
        title: 'Withdrawal Recovery',
        description: 'Retry or manually settle stuck payouts',
        icon: 'build-circle',
        route: ROUTES.ADMIN.WITHDRAWAL_RECOVERY,
      },
      {
        id: 'balance-reconciliation',
        title: 'Balance Reconciliation',
        description: 'Compare ledger balances against Stripe',
        icon: 'sync-alt',
        route: ROUTES.ADMIN.BALANCE_RECONCILIATION,
      },
    ],
  },
  {
    title: 'Trust & Safety',
    entries: [
      {
        id: 'moderation',
        title: 'Moderation Queue',
        description: 'Flagged listings: promotional / spam detection and takedown',
        icon: 'shield',
        route: ROUTES.ADMIN.MODERATION,
      },
      {
        id: 'review-actions',
        title: 'Review actions',
        description: 'Record a contact, settle a review item or allow a held cash out',
        icon: 'support-agent',
        route: ROUTES.ADMIN.REVIEW_ACTIONS,
      },
      {
        id: 'disputes',
        title: 'Disputes',
        description: 'Bounty disputes awaiting a decision',
        icon: 'gavel',
        route: ROUTES.ADMIN.DISPUTES,
      },
      {
        id: 'reports',
        title: 'Reports',
        description: 'User-submitted reports queue',
        icon: 'report',
        route: ROUTES.ADMIN.REPORTS,
      },
    ],
  },
  {
    title: 'Insight',
    entries: [
      {
        id: 'analytics',
        title: 'Analytics',
        description: 'Activity, conversion and revenue trends',
        icon: 'analytics',
        route: ROUTES.ADMIN.ANALYTICS,
      },
      {
        id: 'audit',
        title: 'Audit Log',
        description: 'Every recorded admin and system action',
        icon: 'history',
        route: ROUTES.ADMIN.AUDIT_LOGS,
      },
    ],
  },
  {
    title: 'Console',
    entries: [
      {
        id: 'settings',
        title: 'Settings',
        description: 'Console preferences and security',
        icon: 'settings',
        route: ROUTES.ADMIN.SETTINGS.INDEX,
      },
      {
        id: 'support',
        title: 'Support',
        description: 'Operator help and product feedback',
        icon: 'help',
        route: ROUTES.ADMIN.SUPPORT.INDEX,
      },
    ],
  },
];

const WINDOW_IDS = OVERVIEW_WINDOWS.map((w) => w.id) as OverviewWindowId[];
const WINDOW_LABEL = Object.fromEntries(OVERVIEW_WINDOWS.map((w) => [w.id, w.label])) as Record<
  OverviewWindowId,
  string
>;

/** Where each attention item goes. Support cases have no admin screen yet. */
const ATTENTION_ROUTES: Record<string, string> = {
  disputes: ROUTES.ADMIN.DISPUTES,
  reconciliation: ROUTES.ADMIN.BALANCE_RECONCILIATION,
  'listing-findings': ROUTES.ADMIN.BALANCE_RECONCILIATION,
  'ops-alerts': ROUTES.ADMIN.COMMAND_CENTER,
  'moderation-alerts': ROUTES.ADMIN.MODERATION,
  'payment-failures': ROUTES.ADMIN.COMMAND_CENTER,
  'payout-failures': ROUTES.ADMIN.WITHDRAWAL_RECOVERY,
  'failed-withdrawals': ROUTES.ADMIN.WITHDRAWAL_RECOVERY,
  'webhook-failures': ROUTES.ADMIN.COMMAND_CENTER,
  'review-queue': ROUTES.ADMIN.TODAY_FILTERED('review'),
  'moderation-queue': ROUTES.ADMIN.MODERATION,
  reports: ROUTES.ADMIN.REPORTS,
  'id-reviews': ROUTES.ADMIN.VERIFICATIONS,
  withdrawals: ROUTES.ADMIN.TRANSACTIONS,
};

export default function AdminDashboard() {
  const router = useRouter();
  const { theme } = useAppTheme();
  const [windowId, setWindowId] = useState<OverviewWindowId>('30d');
  const { overview, funnel, isLoading, isRefreshing, error, funnelError, refetch } =
    useAdminOverview(windowId);
  const today = useNeedsAttention('external');
  const { preferences } = useAdminPreferences();

  // Pull and auto-refresh cover the Today line as well as the overview.
  const refreshAll = () => {
    void refetch();
    void today.refetch();
  };

  // Auto-refresh is an operator preference (Settings -> Console preferences).
  // 0 disables it. The ref keeps the interval from being torn down and rebuilt
  // on every render just because `refetch` changed identity.
  const refetchRef = useRef(refreshAll);
  refetchRef.current = refreshAll;
  useEffect(() => {
    const seconds = preferences.autoRefreshSeconds;
    if (!seconds) return;
    const timer = setInterval(() => refetchRef.current(), seconds * 1000);
    return () => clearInterval(timer);
  }, [preferences.autoRefreshSeconds]);

  const go = useCallback((route: string) => router.push(route as never), [router]);

  const band = useMemo(() => buildAttentionBand(overview, ATTENTION_ROUTES), [overview]);
  // Badge each shortcut with the attention items that open that page.
  const shortcutCounts: Record<string, number> = {};
  for (const item of band.items) {
    shortcutCounts[item.route] = (shortcutCounts[item.route] ?? 0) + item.count;
  }
  if (today.data) shortcutCounts[ROUTES.ADMIN.TODAY] = inboxCount(today.data.items);
  const range = overview
    ? formatUtcRange(overview.window.from, overview.window.to)
    : (() => {
        const w = resolveWindow(windowId);
        return formatUtcRange(w.from, w.to);
      })();
  const windowTitle = `${WINDOW_LABEL[windowId]} · ${range}`;

  if (error && !overview) {
    return (
      <AdminScreen>
        <AdminHeader title="Dashboard" backFallback={ROUTES.TABS.BOUNTY_APP} />
        <AdminError
          title="Couldn't load the dashboard"
          message="admin_overview could not be read. This usually means the session expired, the account is not an admin, or the migration is not applied in this environment."
          detail={error}
          onRetry={refetch}
        />
      </AdminScreen>
    );
  }

  const held = overview?.metrics.held as AdminHeldMetric | undefined;
  const removed = metricValue(overview, 'removed_by_moderation');
  const inProgress = metricValue(overview, 'in_progress_now');
  const unopened = metricValue(overview, 'offers_unopened_24h');
  const notVerified = metricValue(overview, 'completed_not_verified');

  return (
    <AdminScreen>
      <AdminHeader title="Dashboard" backFallback={ROUTES.TABS.BOUNTY_APP} />
      <AdminFilterChips
        options={WINDOW_IDS}
        value={windowId}
        onChange={setWindowId}
        labelFor={(id) => WINDOW_LABEL[id]}
      />
      {/* A refresh that fails while data is already on screen degrades to a
          banner rather than replacing good rows with an error page. */}
      {error && overview ? <AdminErrorBanner message={error} onRetry={refetch} /> : null}

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={refreshAll} tintColor={theme.primary} />
        }
      >
        {isLoading && !overview ? (
          <AdminLoading shape="dashboard" label="Loading the overview…" />
        ) : (
          <>
            {overview ? <AlertReportCard band={band} range={windowTitle} /> : null}

            <QuickAccess
              counts={shortcutCounts}
              incomplete={!overview || band.failed.length > 0}
              onOpen={go}
            />

            {/* ── Needs attention ─────────────────────────────────────── */}
            <AdminSection
              title="Needs attention"
              subtitle={`Queues: unresolved now. Failures: ${range}.`}
            >
              <AttentionBandView
                band={band}
                windowLabel={WINDOW_LABEL[windowId]}
                onOpen={go}
                onRetry={refetch}
              />
            </AdminSection>

            {/* ── Today inbox ─────────────────────────────────────────── */}
            <AdminSection title="Today" subtitle="Waiting on someone now · external accounts">
              <TodaySummary inbox={today} onOpen={() => go(ROUTES.ADMIN.TODAY)} />
            </AdminSection>

            {/* ── Marketplace, in the window ──────────────────────────── */}
            <ReportCard title="Marketplace" subtitle={`${windowTitle} · external accounts`}>
              <View style={styles.tiles}>
                <OverviewTile
                  overview={overview}
                  metric="published"
                  label="Bounties published"
                  icon="add-circle-outline"
                  hint={removed == null ? undefined : `${removed.toLocaleString()} removed by moderation`}
                  onPress={() => go(ROUTES.ADMIN.BOUNTIES)}
                />
                <OverviewTile overview={overview} metric="offers" label="Offers sent" icon="how-to-reg" />
                <OverviewTile overview={overview} metric="hires" label="Helpers hired" icon="handshake" />
                <OverviewTile
                  overview={overview}
                  metric="verified_completions"
                  label="Verified completions"
                  icon="check-circle"
                  tone={(n) => (n > 0 ? 'success' : 'neutral')}
                  hint={
                    notVerified == null
                      ? undefined
                      : `${notVerified.toLocaleString()} marked completed, not verified (now)`
                  }
                />
              </View>
            </ReportCard>

            {/* ── Right now ───────────────────────────────────────────── */}
            <ReportCard title="Right now" subtitle="Live state, not windowed · external accounts">
              <View style={styles.tiles}>
                <OverviewTile
                  overview={overview}
                  metric="open_now"
                  label="Open bounties"
                  icon="work"
                  hint={inProgress == null ? undefined : `${inProgress.toLocaleString()} in progress`}
                  onPress={() => go(ROUTES.ADMIN.TODAY_FILTERED('liquidity'))}
                />
                <OverviewTile
                  overview={overview}
                  metric="offers_waiting"
                  label="Offers waiting on a poster"
                  icon="hourglass-empty"
                  tone={(n) => (n > 0 ? 'warning' : 'neutral')}
                  hint={unopened == null ? undefined : `${unopened.toLocaleString()} unopened for 24h+`}
                  onPress={() => go(ROUTES.ADMIN.TODAY_FILTERED('liquidity'))}
                />
                <OverviewTile
                  overview={overview}
                  metric="held"
                  label="Money held"
                  icon="lock"
                  money
                  tone={(n) => (n > 0 ? 'warning' : 'neutral')}
                  hint={
                    held && metricValue(overview, 'held') != null
                      ? `wallet ${formatMoney(held.v1)} · Stripe ${formatMoney(held.v2 + held.v3)}`
                      : undefined
                  }
                  onPress={() => go(ROUTES.ADMIN.ANOMALIES)}
                />
              </View>
            </ReportCard>

            {/* ── Central metric ──────────────────────────────────────── */}
            <AdminSection
              title="Verified completion"
              subtitle={`Bounties published ${WINDOW_LABEL[windowId].toLowerCase()} · ${range} · external accounts`}
            >
              {funnel ? (
                <CompletionFunnelPanel funnel={funnel} />
              ) : funnelError ? (
                <AdminPanel>
                  <TouchableOpacity onPress={refetch} accessibilityRole="button" style={styles.inline}>
                    <MaterialIcons name="help-outline" size={20} color={theme.warning} />
                    <Text style={{ color: theme.warning, fontSize: 14, flex: 1 }}>
                      Couldn&apos;t check the completion funnel. Tap to retry.
                    </Text>
                  </TouchableOpacity>
                </AdminPanel>
              ) : null}
            </AdminSection>

            {/* ── Destinations, grouped by responsibility ─────────────── */}
            {NAV_GROUPS.map((group) => (
              <AdminSection key={group.title} title={group.title}>
                <AdminPanel style={{ paddingVertical: 0 }}>
                  {group.entries.map((entry, index) => (
                    <TouchableOpacity
                      key={entry.id}
                      onPress={() => go(entry.route)}
                      accessibilityRole="link"
                      accessibilityLabel={entry.title}
                      style={[
                        styles.navRow,
                        {
                          paddingVertical: theme.spacing.lg,
                          borderBottomWidth:
                            index === group.entries.length - 1 ? 0 : StyleSheet.hairlineWidth,
                          borderBottomColor: theme.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.navIcon,
                          { backgroundColor: withAlpha(theme.primary, 0.12), borderRadius: theme.radius.md },
                        ]}
                      >
                        <MaterialIcons name={entry.icon} size={20} color={theme.primary} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text }}>
                          {entry.title}
                        </Text>
                        <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
                          {entry.description}
                        </Text>
                      </View>
                      <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
                    </TouchableOpacity>
                  ))}
                </AdminPanel>
              </AdminSection>
            ))}
          </>
        )}
      </ScrollView>
    </AdminScreen>
  );
}

/**
 * One line per urgency group from admin_needs_attention(). A failed source is
 * named, never folded into a lower number.
 */
function TodaySummary({
  inbox,
  onOpen,
}: {
  inbox: ReturnType<typeof useNeedsAttention>;
  onOpen: () => void;
}) {
  const { theme } = useAppTheme();
  const { data, error, isLoading } = inbox;
  const groups = data ? groupByUrgency(data.items) : [];
  const failed = data ? failedSources(data.sources) : [];
  const byUrgency = Object.fromEntries(groups.map((g) => [g.urgency, g.items.length]));
  const text = isLoading && !data
    ? 'Checking…'
    : !data
      ? `Couldn't check the Today inbox${error ? ` (${error})` : ''}.`
      : `${inboxCount(data.items).toLocaleString()} waiting · ${URGENCY_ORDER.map(
          (u) => `${URGENCY_TITLE[u]} ${(byUrgency[u] ?? 0).toLocaleString()}`
        ).join(' · ')}`;
  return (
    <AdminPanel onPress={onOpen}>
      <View style={styles.inline}>
        <MaterialIcons name="inbox" size={20} color={theme.primary} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.text, fontSize: 14, fontWeight: '600' }}>{text}</Text>
          {failed.map((f) => (
            <Text key={f.source} style={{ color: theme.warning, fontSize: 12 }}>
              {couldntCheckText(f)}
            </Text>
          ))}
        </View>
        <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
      </View>
    </AdminPanel>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  tiles: {
    padding: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  navIcon: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
