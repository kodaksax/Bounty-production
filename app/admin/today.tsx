// app/admin/today.tsx — the Today inbox. The console opens here.
//
// Everything admin_needs_attention() finds (Admin Operations Audit
// 2026-12-01, OPS-01): money on dead jobs, offers about to close unanswered,
// work waiting on review, quiet helpers, cancellations, stale listings, jobs
// with no offers, payments that can't be verified, records that disagree, and
// the queue counts. Grouped Now / Today / This week / Watch.
//
//  - The Liquidity Board and Review Queue are filters here; their old routes
//    redirect with ?filter=liquidity / ?filter=review.
//  - A source that could not be read says "Couldn't check <source>". The
//    empty state lists every source it checked; it is never a bare all-clear.
//  - The number in the header is the rows on screen, not snoozed.
//  - Row actions: Open, Snooze 24h (with a note, logged) and, where a person
//    can unblock the job, Nudge poster / Nudge helper: a templated reminder,
//    previewed in the confirm sheet, one per job per person per 24h, logged.
//    The row shows the last nudge and what happened to it. Money rows open the
//    job only; nothing on this screen moves money.
import { MaterialIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { FirstPosterRecoverySection } from '../../components/admin/FirstPosterRecoverySection';
import { LastNudgeLine, NudgeButton, useNudgeFlow, useNudgeHistory } from '../../components/admin/Nudge';
import { errorMessage, useAdminSheet } from '../../components/admin/ConfirmSheet';
import {
  AdminError,
  AdminErrorBanner,
  AdminFilterChips,
  AdminLoading,
  AdminPanel,
  AdminScreen,
  formatDateTime,
  formatMoney,
  withAlpha,
} from '../../components/admin/AdminUI';
import { useAppTheme } from '../../hooks/use-app-theme';
import { useNeedsAttention } from '../../hooks/useNeedsAttention';
import type { AdminMetricClass } from '../../lib/admin/adminOverviewClient';
import {
  BUCKET_INFO,
  TODAY_FILTERS,
  TODAY_FILTER_LABEL,
  WAITING_ON_LABEL,
  couldntCheckText,
  dueText,
  emptyStateText,
  failedSources,
  formatAge,
  groupByUrgency,
  inboxCount,
  isSnoozed,
  matchesFilter,
  needsAttentionClient,
  openRoute,
  parseTodayFilter,
  sourcesForFilter,
  type AttentionBucket,
  type AttentionItem,
  type AttentionUrgency,
  type TodayFilter,
  type UrgencyGroup,
} from '../../lib/admin/needsAttentionClient';
import {
  historyKey,
  nudgeTargetsForItem,
  type NudgeRecord,
  type NudgeTarget,
} from '../../lib/admin/nudgeClient';
import { ROUTES } from '../../lib/routes';

const CLASSES: AdminMetricClass[] = ['external', 'internal', 'unknown', 'all'];
const CLASS_LABEL: Record<AdminMetricClass, string> = {
  external: 'External',
  internal: 'Internal & test',
  unknown: 'Deleted posters',
  all: 'All accounts',
};

export default function AdminTodayScreen() {
  const [cls, setCls] = useState<AdminMetricClass>('external');
  const state = useNeedsAttention(cls);
  return <TodayInbox state={state} cls={cls} onClassChange={setCls} />;
}

/** The screen without its data source, so it can be rendered from fixtures. */
export function TodayInbox({
  state,
  cls,
  onClassChange,
}: {
  state: ReturnType<typeof useNeedsAttention>;
  cls: AdminMetricClass;
  onClassChange: (next: AdminMetricClass) => void;
}) {
  const router = useRouter();
  const { theme } = useAppTheme();
  const sheet = useAdminSheet();
  const params = useLocalSearchParams<{ filter?: string }>();
  const [filter, setFilter] = useState<TodayFilter>(() => parseTodayFilter(params.filter));
  const { data, isLoading, isRefreshing, error, refetch } = state;
  const [snoozingKey, setSnoozingKey] = useState<string | null>(null);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showGlossary, setShowGlossary] = useState(false);
  const nudge = useNudgeFlow();

  // An old Liquidity Board / Review Queue link lands here with ?filter=.
  useEffect(() => {
    setFilter(parseTodayFilter(params.filter));
  }, [params.filter]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const sources = useMemo(() => data?.sources ?? [], [data]);
  const visible = useMemo(() => items.filter((i) => matchesFilter(i, filter)), [items, filter]);
  const groups = useMemo(() => groupByUrgency(visible), [visible]);
  const snoozed = useMemo(() => visible.filter((i) => isSnoozed(i)), [visible]);
  const count = inboxCount(visible);
  const scope = sourcesForFilter(filter);
  const failed = failedSources(sources).filter((s) => !scope || scope.includes(s.source) || s.source === 'snoozes');

  // Last nudge per job and person, for the rows a person can unblock.
  const nudgeBountyIds = useMemo(
    () => items.filter((i) => nudgeTargetsForItem(i).length > 0).map((i) => i.bountyId as string),
    [items]
  );
  const nudgeHistory = useNudgeHistory(nudgeBountyIds, data);
  const refreshAll = useCallback(async () => {
    await Promise.all([refetch(), nudgeHistory.refetch()]);
  }, [refetch, nudgeHistory]);

  const sendNudge = useCallback(
    async (item: AttentionItem, target: NudgeTarget) => {
      if (!item.bountyId) return;
      const sent = await nudge({
        bountyId: item.bountyId,
        userId: target.userId,
        role: target.role,
        preferred: target.preferred,
        note: `From Today: ${BUCKET_INFO[item.bucket].title}. ${item.reason}`.slice(0, 500),
      });
      if (sent) await nudgeHistory.refetch();
    },
    [nudge, nudgeHistory]
  );

  const nudgeProps = (item: AttentionItem) => ({
    nudgeTargets: nudgeTargetsForItem(item),
    nudgeRecords: nudgeHistory.records,
    nudgeHistoryFailed: nudgeHistory.failed,
    onNudge: (target: NudgeTarget) => sendNudge(item, target),
  });

  const open = useCallback(
    (item: AttentionItem) => {
      const route = openRoute(item);
      if (route) router.push(route as never);
    },
    [router]
  );

  const snooze = useCallback(
    async (item: AttentionItem, note: string) => {
      try {
        await needsAttentionClient.snooze(item.key, note, 24);
        setSnoozingKey(null);
        sheet.notify({ tone: 'success', title: 'Snoozed for 24 hours', message: item.title });
        await refetch();
      } catch (e) {
        sheet.notify({ tone: 'error', title: "Couldn't snooze", message: errorMessage(e, String(e)) });
      }
    },
    [refetch, sheet]
  );

  if (error && !data) {
    return (
      <AdminScreen>
        <AdminHeader title="Today" backFallback={ROUTES.ADMIN.INDEX} actions={<DashboardButton />} />
        <AdminError
          title="Couldn't check anything"
          message="admin_needs_attention could not be read. The session may have expired, the account may not be an admin, or the migration is not applied in this environment. This is not an all-clear."
          detail={error}
          onRetry={refetch}
        />
      </AdminScreen>
    );
  }

  const header = (
    <View style={{ gap: theme.spacing.sm, marginBottom: theme.spacing.md }}>
      {filter === 'all' && cls === 'external' ? <FirstPosterRecoverySection reloadKey={data} /> : null}
      {failed.map((f) => (
        <TouchableOpacity
          key={`failed-${f.source}`}
          onPress={refetch}
          accessibilityRole="button"
          accessibilityLabel={`${couldntCheckText(f)}. Retry`}
          style={[
            styles.notice,
            {
              backgroundColor: withAlpha(theme.warning, 0.12),
              borderColor: withAlpha(theme.warning, 0.35),
              borderRadius: theme.radius.lg,
              padding: theme.spacing.md,
            },
          ]}
        >
          <MaterialIcons name="help-outline" size={20} color={theme.warning} />
          <Text style={{ color: theme.text, fontSize: 14, flex: 1 }}>
            {couldntCheckText(f)}
            {f.source === 'snoozes' ? ', so snoozed items are shown as waiting' : ''}. Tap to retry.
          </Text>
        </TouchableOpacity>
      ))}
      {filter === 'review' ? (
        <AdminPanel onPress={() => router.push(ROUTES.ADMIN.REVIEW_ACTIONS as never)}>
          <View style={styles.inline}>
            <MaterialIcons name="support-agent" size={20} color={theme.primary} />
            <Text style={{ color: theme.text, fontSize: 14, flex: 1 }}>
              Record a contact, settle a review item or allow a held cash out in Review actions.
            </Text>
            <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
          </View>
        </AdminPanel>
      ) : null}
    </View>
  );

  const footer = (
    <View style={{ gap: theme.spacing.md, marginTop: theme.spacing.md }}>
      {snoozed.length > 0 ? (
        <View>
          <TouchableOpacity
            onPress={() => setShowSnoozed((v) => !v)}
            accessibilityRole="button"
            accessibilityState={{ expanded: showSnoozed }}
            style={styles.inline}
          >
            <MaterialIcons name={showSnoozed ? 'expand-less' : 'expand-more'} size={20} color={theme.textSecondary} />
            <Text style={{ color: theme.textSecondary, fontSize: 14, fontWeight: '600' }}>
              {snoozed.length} snoozed (not counted above)
            </Text>
          </TouchableOpacity>
          {showSnoozed
            ? snoozed.map((item) => (
                <TodayRow key={item.key} item={item} onOpen={() => open(item)} snoozedView {...nudgeProps(item)} />
              ))
            : null}
        </View>
      ) : null}
      <TouchableOpacity
        onPress={() => setShowGlossary((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: showGlossary }}
        style={styles.inline}
      >
        <MaterialIcons name="info-outline" size={18} color={theme.textSecondary} />
        <Text style={{ color: theme.textSecondary, fontSize: 13 }}>What each group means</Text>
      </TouchableOpacity>
      {showGlossary ? <Glossary /> : null}
    </View>
  );

  const empty = isLoading ? null : (
    <AdminPanel>
      <View style={styles.inline}>
        <MaterialIcons
          name={failed.length ? 'help-outline' : 'check-circle-outline'}
          size={20}
          color={failed.length ? theme.warning : theme.success}
        />
        <Text style={{ color: theme.textSecondary, fontSize: 14, flex: 1, lineHeight: 20 }}>
          {failed.length
            ? `Nothing waiting in the sources that could be read. ${emptyStateText(sources, scope).replace(/^Nothing waiting\. /, '')}`
            : emptyStateText(sources, scope)}
        </Text>
      </View>
    </AdminPanel>
  );

  return (
    <AdminScreen>
      <AdminHeader
        title="Today"
        subtitle={
          data
            ? `${count.toLocaleString()} waiting · ${CLASS_LABEL[cls].toLowerCase()}${filter === 'all' ? '' : ` · ${TODAY_FILTER_LABEL[filter].toLowerCase()}`}`
            : undefined
        }
        backFallback={ROUTES.ADMIN.INDEX}
        actions={<DashboardButton />}
      />
      <AdminFilterChips
        options={TODAY_FILTERS}
        value={filter}
        onChange={setFilter}
        labelFor={(f) => {
          const n = inboxCount(items.filter((i) => matchesFilter(i, f)));
          return data ? `${TODAY_FILTER_LABEL[f]} ${n}` : TODAY_FILTER_LABEL[f];
        }}
      />
      <AdminFilterChips options={CLASSES} value={cls} onChange={onClassChange} labelFor={(c) => CLASS_LABEL[c]} />
      {error && data ? <AdminErrorBanner message={error} onRetry={refetch} /> : null}

      {isLoading && !data ? (
        <AdminLoading shape="list" label="Checking what's waiting…" />
      ) : (
        <SectionList<AttentionItem, UrgencyGroup & { data: AttentionItem[] }>
          sections={groups.map((g) => ({ ...g, data: g.items }))}
          keyExtractor={(item) => item.key}
          stickySectionHeadersEnabled={false}
          // Without flex: 1 a long list squeezes the two chip bars to zero height on web.
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 64 }}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          ListEmptyComponent={empty}
          renderSectionHeader={({ section }) => (
            <GroupHeader urgency={section.urgency} title={section.title} count={section.items.length} />
          )}
          renderItem={({ item }) => (
            <TodayRow
              item={item}
              onOpen={() => open(item)}
              snoozing={snoozingKey === item.key}
              onStartSnooze={() => setSnoozingKey(item.key)}
              onCancelSnooze={() => setSnoozingKey(null)}
              onSnooze={(note) => snooze(item, note)}
              {...nudgeProps(item)}
            />
          )}
          refreshControl={
            <RefreshControl refreshing={isRefreshing} onRefresh={refreshAll} tintColor={theme.primary} />
          }
        />
      )}
    </AdminScreen>
  );
}

function DashboardButton() {
  const router = useRouter();
  const { theme } = useAppTheme();
  return (
    <TouchableOpacity
      onPress={() => router.push(ROUTES.ADMIN.INDEX as never)}
      accessibilityRole="link"
      accessibilityLabel="Dashboard"
      style={{ padding: 6, borderRadius: 6, backgroundColor: theme.surfaceSecondary }}
    >
      <MaterialIcons name="dashboard" size={22} color={theme.textSecondary} />
    </TouchableOpacity>
  );
}

function urgencyColor(theme: ReturnType<typeof useAppTheme>['theme'], urgency: AttentionUrgency): string {
  switch (urgency) {
    case 'now':
      return theme.error;
    case 'today':
      return theme.warning;
    case 'this_week':
      return theme.primary;
    default:
      return theme.textSecondary;
  }
}

function GroupHeader({ urgency, title, count }: { urgency: AttentionUrgency; title: string; count: number }) {
  const { theme } = useAppTheme();
  return (
    <View style={[styles.inline, { marginTop: theme.spacing.md, marginBottom: theme.spacing.sm }]}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: urgencyColor(theme, urgency) }} />
      <Text style={{ fontSize: 16, fontWeight: '700', color: theme.text }} accessibilityRole="header">
        {title} · {count.toLocaleString()}
      </Text>
    </View>
  );
}

function TodayRow({
  item,
  onOpen,
  snoozing,
  onStartSnooze,
  onCancelSnooze,
  onSnooze,
  snoozedView,
  nudgeTargets = [],
  nudgeRecords,
  nudgeHistoryFailed,
  onNudge,
}: {
  item: AttentionItem;
  onOpen: () => void;
  snoozing?: boolean;
  onStartSnooze?: () => void;
  onCancelSnooze?: () => void;
  onSnooze?: (note: string) => Promise<void>;
  snoozedView?: boolean;
  nudgeTargets?: NudgeTarget[];
  nudgeRecords?: Map<string, NudgeRecord>;
  nudgeHistoryFailed?: boolean;
  onNudge?: (target: NudgeTarget) => void;
}) {
  const { theme } = useAppTheme();
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const color = urgencyColor(theme, item.urgency);
  const due = dueText(item);
  const canOpen = openRoute(item) != null;
  const muted = { fontSize: 12, color: theme.textSecondary } as const;

  const submit = async () => {
    if (!onSnooze || !note.trim() || saving) return;
    setSaving(true);
    try {
      await onSnooze(note);
      setNote('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: theme.border,
          borderLeftColor: color,
          borderRadius: theme.radius.lg,
          marginBottom: theme.spacing.sm,
          opacity: snoozedView ? 0.75 : 1,
        },
      ]}
    >
      <Text style={{ fontSize: 11, fontWeight: '700', color, letterSpacing: 0.4 }}>
        {BUCKET_INFO[item.bucket].title.toUpperCase()}
      </Text>
      <View style={styles.inline}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text, flex: 1 }} numberOfLines={2}>
          {item.title}
        </Text>
        {item.amount != null ? (
          <Text style={{ fontSize: 13, fontWeight: '700', color: theme.textSecondary }}>{formatMoney(item.amount)}</Text>
        ) : null}
      </View>
      <Text style={{ fontSize: 14, color: theme.text, lineHeight: 20 }}>{item.reason}</Text>
      <Text style={muted}>
        {WAITING_ON_LABEL[item.waitingOn]}
        {item.ageHours != null ? ` · ${formatAge(item.ageHours)}` : ''}
        {due ? ` · ${due}` : ''}
      </Text>
      {item.suggestedAction ? (
        <Text style={[muted, { fontStyle: 'italic' }]}>{item.suggestedAction}</Text>
      ) : null}
      {item.bountyId
        ? nudgeTargets.map((t) => {
            const rec = nudgeRecords?.get(historyKey(item.bountyId as string, t.userId));
            if (rec) return <LastNudgeLine key={`nudge-${t.userId}`} record={rec} />;
            return nudgeHistoryFailed ? (
              <Text key={`nudge-${t.userId}`} style={[muted, { color: theme.warning }]}>
                Couldn&apos;t check past nudges to the {t.role}
              </Text>
            ) : null;
          })
        : null}
      {snoozedView && item.snoozedUntil ? (
        <Text style={muted}>
          Snoozed until {formatDateTime(item.snoozedUntil)}: “{item.snoozeNote}”
        </Text>
      ) : null}

      {snoozing ? (
        <View style={{ gap: 8, marginTop: 6 }}>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="Why snooze? (required, shown in the Audit Log)"
            placeholderTextColor={theme.textSecondary}
            maxLength={500}
            autoFocus
            accessibilityLabel="Snooze note"
            style={[
              styles.input,
              { color: theme.text, borderColor: theme.border, backgroundColor: theme.surfaceSecondary, borderRadius: theme.radius.md },
            ]}
          />
          <View style={styles.inline}>
            <RowAction
              icon="snooze"
              label={saving ? 'Snoozing…' : 'Snooze 24h'}
              onPress={submit}
              disabled={!note.trim() || saving}
            />
            <RowAction icon="close" label="Cancel" onPress={() => onCancelSnooze?.()} />
          </View>
        </View>
      ) : (
        <View style={[styles.inline, { marginTop: 6, flexWrap: 'wrap' }]}>
          {canOpen ? (
            <RowAction icon="open-in-new" label={item.bountyId ? 'Open job' : 'Open queue'} onPress={onOpen} />
          ) : null}
          {!snoozedView && onStartSnooze ? <RowAction icon="snooze" label="Snooze 24h" onPress={onStartSnooze} /> : null}
          {onNudge && item.bountyId
            ? nudgeTargets.map((t) => (
                <NudgeButton
                  key={`nudge-btn-${t.userId}`}
                  role={t.role}
                  last={nudgeRecords?.get(historyKey(item.bountyId as string, t.userId))}
                  onPress={() => onNudge(t)}
                />
              ))
            : null}
        </View>
      )}
    </View>
  );
}

function RowAction({
  icon,
  label,
  onPress,
  disabled,
}: {
  icon: keyof typeof MaterialIcons.glyphMap;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { theme } = useAppTheme();
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={[styles.action, { borderColor: theme.border, opacity: disabled ? 0.5 : 1 }]}
    >
      <MaterialIcons name={icon} size={16} color={theme.primary} />
      <Text style={{ fontSize: 13, color: theme.text }}>{label}</Text>
    </TouchableOpacity>
  );
}

function Glossary() {
  const { theme } = useAppTheme();
  return (
    <AdminPanel>
      {(Object.keys(BUCKET_INFO) as AttentionBucket[]).map((b) => (
        <View key={b} style={{ marginBottom: theme.spacing.md }}>
          <Text style={{ fontSize: 14, fontWeight: '600', color: theme.text }}>{BUCKET_INFO[b].title}</Text>
          <Text style={{ fontSize: 13, color: theme.textSecondary, lineHeight: 18 }}>{BUCKET_INFO[b].rule}</Text>
          <Text style={{ fontSize: 11, color: theme.textSecondary, fontFamily: 'monospace', marginTop: 2 }}>
            {b}: {BUCKET_INFO[b].dbTerms}
          </Text>
        </View>
      ))}
    </AdminPanel>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderLeftWidth: 4, padding: 14, gap: 4 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1 },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 36,
  },
  input: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, minHeight: 44 },
});
