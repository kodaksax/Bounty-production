// app/admin/review-actions.tsx — support queue for stalled bounties (trust-spine T6 / T22)
//
// Was /admin/review-queue. The queue itself is now Today's Review filter
// (admin_needs_attention); that route redirects there. This screen stays for
// the actions Today does not have yet: Contacted, Resolve and Allow cash out.
//
// Work that waited 72h on the poster, and every dispute (including a poster's
// "Hunter hasn't responded"). Items close themselves when the poster acts or a
// dispute is ruled on; this screen records that support contacted someone, or
// how support settled it. Moving money stays in the dispute screen.
//
// Nudge poster / Nudge helper replace the old Poster / Hunter buttons, which
// opened the operator's personal chat with no template and no log (OPS-03).
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { NudgeButton, useNudgeFlow } from '../../components/admin/Nudge';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../components/admin/ConfirmSheet';
import {
  AdminEmpty,
  AdminError,
  AdminErrorBanner,
  AdminLoading,
  AdminScreen,
  formatMoney,
  formatRelative,
} from '../../components/admin/AdminUI';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  TRUST_REVIEW_RESOLUTION_LABELS,
  clearEarningsHold,
  describeTrustReviewItem,
  fetchTrustReviewQueue,
  updateTrustReviewItem,
  type TrustReviewAdminResolution,
  type TrustReviewItem,
} from '../../lib/admin/trustReviewQueueClient';
import type { NudgeRole } from '../../lib/admin/nudgeClient';
import { ROUTES } from '../../lib/routes';

/** The job and both people, so a money decision names who it is about. */
function itemTarget(item: TrustReviewItem): SheetTargetRow[] {
  return [
    { label: 'Job', value: item.bountyTitle ?? 'Unknown job' },
    {
      label: 'Poster',
      value: item.posterName ?? item.posterId ?? 'Account deleted',
      mono: !item.posterName && !!item.posterId,
    },
    {
      label: 'Helper',
      value: item.hunterName ?? item.hunterId ?? 'None',
      mono: !item.hunterName && !!item.hunterId,
    },
  ];
}

export default function AdminReviewQueueScreen() {
  const router = useRouter();
  const { theme } = useAppTheme();
  const [items, setItems] = useState<TrustReviewItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sheet = useAdminSheet();
  const nudge = useNudgeFlow();

  const load = useCallback(async (refresh = false) => {
    if (refresh) setIsRefreshing(true);
    try {
      setItems(await fetchTrustReviewQueue(false));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const update = useCallback(
    async (item: TrustReviewItem, status: 'contacted' | 'resolved', resolution?: TrustReviewAdminResolution) => {
      try {
        await updateTrustReviewItem(item.id, status, resolution);
        await load();
      } catch (e) {
        sheet.notify({ tone: 'error', title: "Couldn't update", message: errorMessage(e, String(e)) });
      }
    },
    [load, sheet]
  );

  const allowCashOut = useCallback(
    async (item: TrustReviewItem) => {
      const amount = formatMoney(Number(item.facts?.amount ?? 0));
      const ok = await sheet.confirm({
        title: 'Allow cash out?',
        body: 'Only do this after checking the two accounts are not the same person.',
        target: [
          ...itemTarget(item),
          { label: 'Helper can cash out', value: `Up to ${amount}`, tone: 'warning' },
        ],
        confirmLabel: 'Allow cash out',
        destructive: true,
      });
      if (!ok) return;
      try {
        const { moved } = await clearEarningsHold(item.id);
        await load();
        sheet.notify({ tone: 'success', title: 'Cash out allowed', message: `${formatMoney(moved)} can now be cashed out.` });
      } catch (e) {
        sheet.notify({ tone: 'error', title: "Couldn't update", message: errorMessage(e, String(e)) });
      }
    },
    [load, sheet]
  );

  const resolve = useCallback(
    async (item: TrustReviewItem) => {
      const choice = await sheet.choose<TrustReviewAdminResolution>({
        title: 'How was this settled?',
        body: "Record the outcome only after the money moved (or didn't need to). Resolving here does not release or refund anything.",
        target: itemTarget(item),
        options: (Object.keys(TRUST_REVIEW_RESOLUTION_LABELS) as TrustReviewAdminResolution[]).map((r) => ({
          value: r,
          label: TRUST_REVIEW_RESOLUTION_LABELS[r],
        })),
      });
      if (choice != null) await update(item, 'resolved', choice);
    },
    [update, sheet]
  );

  if (error && items.length === 0 && !isLoading) {
    return (
      <AdminScreen>
        <AdminHeader title="Review actions" showBack backFallback={ROUTES.ADMIN.TODAY_FILTERED('review')} />
        <AdminError
          title="Couldn't load the review queue"
          message="admin_trust_review_queue() could not be executed. The review-window migration may not be applied to this environment yet."
          detail={error}
          onRetry={() => load()}
        />
      </AdminScreen>
    );
  }

  return (
    <AdminScreen>
      <AdminHeader
        title="Review actions"
        subtitle={`${items.length} open item${items.length === 1 ? '' : 's'}`}
        showBack
        backFallback={ROUTES.ADMIN.TODAY_FILTERED('review')}
      />
      {error && items.length > 0 ? <AdminErrorBanner message={error} onRetry={() => load()} /> : null}
      {isLoading ? (
        <AdminLoading shape="list" label="Loading the review queue…" />
      ) : items.length === 0 ? (
        <AdminEmpty
          icon="task-alt"
          title="Nothing waiting"
          description="No submission has passed its 72-hour review window, and no dispute is open."
        />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 64, gap: 12 }}
          refreshControl={
            <RefreshControl refreshing={isRefreshing} onRefresh={() => load(true)} tintColor={theme.primary} />
          }
          renderItem={({ item }) => (
            <QueueRow
              item={item}
              onViewBounty={item.bountyId ? () => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(item.bountyId!) as never) : undefined}
              onViewDispute={item.disputeId != null ? () => router.push(ROUTES.ADMIN.DISPUTE_DETAIL(item.disputeId!) as never) : undefined}
              onNudge={
                item.bountyId
                  ? (userId, role) =>
                      void nudge({
                        bountyId: item.bountyId!,
                        userId,
                        role,
                        preferred:
                          item.kind === 'completion_review_overdue' && role === 'poster' ? 'poster_review_waiting' : null,
                        note: `From Review actions: ${describeTrustReviewItem(item)}`.slice(0, 500),
                      })
                  : undefined
              }
              onContacted={item.status === 'open' ? () => update(item, 'contacted') : undefined}
              onAllowCashOut={item.kind === 'wallet_earnings_hold' ? () => allowCashOut(item) : undefined}
              onResolve={() => resolve(item)}
            />
          )}
        />
      )}
    </AdminScreen>
  );
}

function hoursLabel(value: unknown): string | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? `${Math.round(n)}h` : null;
}

function QueueRow({
  item,
  onViewBounty,
  onViewDispute,
  onNudge,
  onContacted,
  onAllowCashOut,
  onResolve,
}: {
  item: TrustReviewItem;
  onViewBounty?: () => void;
  onViewDispute?: () => void;
  onNudge?: (userId: string, role: NudgeRole) => void;
  onContacted?: () => void;
  onAllowCashOut?: () => void;
  onResolve: () => void;
}) {
  const { theme } = useAppTheme();
  const sinceAccept = hoursLabel(item.facts.hours_since_acceptance);
  const hunterLast = typeof item.facts.hunter_last_message_at === 'string'
    ? formatRelative(item.facts.hunter_last_message_at as string)
    : 'never';
  const muted = { fontSize: 12, color: theme.textSecondary };

  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border, borderRadius: theme.radius.lg }]}>
      <View style={styles.inline}>
        <Text style={{ fontSize: 12, fontWeight: '700', color: theme.warning ?? '#f59e0b' }}>
          {describeTrustReviewItem(item).toUpperCase()}
        </Text>
        {item.status === 'contacted' ? <Text style={muted}>· contacted</Text> : null}
      </View>
      <View style={styles.inline}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text, flexShrink: 1 }} numberOfLines={2}>
          {item.bountyTitle ?? 'Untitled bounty'}
        </Text>
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.textSecondary }}>
          {item.isForHonor ? 'Honor' : formatMoney(item.amount)}
        </Text>
      </View>
      <Text style={muted}>
        {item.posterName ?? 'Poster'} → {item.hunterName ?? 'Hunter'} · opened {formatRelative(item.openedAt)}
        {sinceAccept ? ` · accepted ${sinceAccept} ago` : ''} · hunter last messaged {hunterLast}
      </Text>
      {item.disputeReason ? (
        <Text style={{ fontSize: 13, color: theme.text }} numberOfLines={3}>
          “{item.disputeReason}”
        </Text>
      ) : null}
      {item.kind === 'completion_review_overdue' ? (
        <Text style={muted}>
          Phase B shadow: {item.autoReleaseEligible ? 'would auto-release' : `would not (${item.autoReleaseBlockers.join(', ')})`}
        </Text>
      ) : null}
      <View style={[styles.inline, { marginTop: 6, flexWrap: 'wrap' }]}>
        {onViewBounty ? <Action icon="open-in-new" label="Bounty" onPress={onViewBounty} /> : null}
        {onViewDispute ? <Action icon="gavel" label="Dispute" onPress={onViewDispute} /> : null}
        {onNudge && item.posterId ? <NudgeButton role="poster" onPress={() => onNudge(item.posterId!, 'poster')} /> : null}
        {onNudge && item.hunterId ? <NudgeButton role="helper" onPress={() => onNudge(item.hunterId!, 'helper')} /> : null}
        {onContacted ? <Action icon="phone-in-talk" label="Contacted" onPress={onContacted} /> : null}
        {onAllowCashOut ? <Action icon="lock-open" label="Allow cash out" onPress={onAllowCashOut} /> : null}
        <Action icon="check-circle" label="Resolve" onPress={onResolve} />
      </View>
    </View>
  );
}

function Action({ icon, label, onPress }: { icon: keyof typeof MaterialIcons.glyphMap; label: string; onPress: () => void }) {
  const { theme } = useAppTheme();
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={[styles.action, { borderColor: theme.border }]}
    >
      <MaterialIcons name={icon} size={16} color={theme.primary} />
      <Text style={{ fontSize: 12, color: theme.text }}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, padding: 14, gap: 6 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  action: { flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 },
});
