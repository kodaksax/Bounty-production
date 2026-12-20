// app/admin/errors.tsx — App errors: what is failing for people, P0 first
//
// One row per failure (code + workflow + operation), built from the
// structured reports lib/services/monitoring.ts reportError() writes. P0/P1
// failures that are open or have come back after being resolved sort to the
// top; triage (investigating / resolved / ignored) is recorded server-side so
// two admins see the same state.
//
// What this screen deliberately does not show: who was affected (a count
// only), message bodies, or anything the device redacted. To dig into one
// occurrence, search client_logs / PostHog by the correlation id.
import { MaterialIcons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import {
  AdminBadge,
  AdminButton,
  AdminEmpty,
  AdminError,
  AdminErrorBanner,
  AdminFilterChips,
  AdminLoading,
  AdminMetricTile,
  AdminPanel,
  AdminScreen,
  AdminSection,
  formatDateTime,
} from '../../components/admin/AdminUI';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  clientErrorsClient,
  isActive,
  type ClientErrorGroup,
  type ClientErrorPriority,
  type ClientErrorTrendPoint,
  type ClientErrorTriageStatus,
} from '../../lib/admin/clientErrorsClient';
import { ROUTES } from '../../lib/routes';

const FILTERS = ['active', 'P0', 'P1', 'P2', 'all'] as const;
type Filter = (typeof FILTERS)[number];

const FILTER_LABELS: Record<Filter, string> = {
  active: 'Needs attention',
  P0: 'P0',
  P1: 'P1',
  P2: 'P2',
  all: 'All',
};

function priorityTone(priority: ClientErrorPriority) {
  return priority === 'P0' ? 'error' : priority === 'P1' ? 'warning' : 'neutral';
}

function triageTone(group: ClientErrorGroup) {
  if (group.regressed) return 'error';
  switch (group.triageStatus) {
    case 'investigating':
      return 'info';
    case 'resolved':
      return 'success';
    case 'ignored':
      return 'cancelled';
    default:
      return 'neutral';
  }
}

function ago(value: string): string {
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) return '—';
  const minutes = Math.max(0, Math.round((Date.now() - t) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function where(group: ClientErrorGroup): string {
  const scope = [group.workflow, group.operation].filter(Boolean).join(' · ');
  return scope || 'Unattributed';
}

export default function AdminAppErrorsScreen() {
  const { theme } = useAppTheme();
  const [groups, setGroups] = useState<ClientErrorGroup[]>([]);
  const [trend, setTrend] = useState<ClientErrorTrendPoint[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('active');

  const load = useCallback(async (refreshing = false) => {
    if (refreshing) setIsRefreshing(true);
    else setIsLoading(true);
    try {
      const [summary, days] = await Promise.all([
        clientErrorsClient.fetchSummary(168),
        clientErrorsClient.fetchTrend(14),
      ]);
      setGroups(summary);
      setTrend(days);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load app errors');
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const setTriage = useCallback(
    async (group: ClientErrorGroup, status: ClientErrorTriageStatus) => {
      if (busy) return;
      setBusy(group.fingerprint);
      setActionError(null);
      try {
        await clientErrorsClient.setTriage(group.fingerprint, status, group.triageNote);
        await load(true);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not update triage');
      } finally {
        setBusy(null);
      }
    },
    [busy, load]
  );

  const visible = useMemo(() => {
    switch (filter) {
      case 'active':
        return groups.filter(isActive);
      case 'all':
        return groups;
      default:
        return groups.filter((g) => g.priority === filter);
    }
  }, [groups, filter]);

  const metrics = useMemo(() => {
    const active = groups.filter(isActive);
    return {
      p0: active.filter((g) => g.priority === 'P0').length,
      p1: active.filter((g) => g.priority === 'P1').length,
      last24h: groups.reduce((sum, g) => sum + g.occurrences24h, 0),
      regressed: groups.filter((g) => g.regressed).length,
    };
  }, [groups]);

  const days = useMemo(() => {
    const byDay = new Map<string, { total: number; p0: number; p1: number }>();
    for (const point of trend) {
      const entry = byDay.get(point.day) ?? { total: 0, p0: 0, p1: 0 };
      entry.total += point.occurrences;
      if (point.priority === 'P0') entry.p0 += point.occurrences;
      if (point.priority === 'P1') entry.p1 += point.occurrences;
      byDay.set(point.day, entry);
    }
    const list = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b));
    const max = Math.max(1, ...list.map(([, v]) => v.total));
    return { list, max };
  }, [trend]);

  if (loadError && groups.length === 0) {
    return (
      <AdminScreen>
        <AdminHeader title="App errors" showBack backFallback={ROUTES.ADMIN.COMMAND_CENTER} />
        <AdminError
          title="Couldn't load app errors"
          message="The error summary could not be read. The client error observability migration may not be applied to this environment yet."
          detail={loadError}
          onRetry={() => load()}
        />
      </AdminScreen>
    );
  }

  return (
    <AdminScreen>
      <AdminHeader
        title="App errors"
        subtitle="Last 7 days · grouped by failure"
        showBack
        backFallback={ROUTES.ADMIN.COMMAND_CENTER}
      />
      <AdminFilterChips options={FILTERS} value={filter} onChange={setFilter} labelFor={(f) => FILTER_LABELS[f]} />

      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 64 }}
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={() => load(true)} tintColor={theme.primary} />
        }
      >
        {actionError ? <AdminErrorBanner message={actionError} /> : null}

        <View style={styles.tiles}>
          <View style={styles.tile}>
            <AdminMetricTile label="P0 needing attention" value={metrics.p0} icon="error" tone={metrics.p0 ? 'error' : 'neutral'} />
          </View>
          <View style={styles.tile}>
            <AdminMetricTile label="P1 needing attention" value={metrics.p1} icon="warning" tone={metrics.p1 ? 'warning' : 'neutral'} />
          </View>
          <View style={styles.tile}>
            <AdminMetricTile label="Occurrences, 24h" value={metrics.last24h.toLocaleString()} icon="timeline" />
          </View>
          <View style={styles.tile}>
            <AdminMetricTile label="Came back after resolve" value={metrics.regressed} icon="replay" tone={metrics.regressed ? 'error' : 'neutral'} />
          </View>
        </View>

        {days.list.length > 0 ? (
          <AdminSection title="Last 14 days">
            <AdminPanel>
              <View style={styles.bars} accessibilityLabel="Daily error occurrences for the last 14 days">
                {days.list.map(([day, value]) => (
                  <View key={day} style={styles.barColumn}>
                    <View
                      style={{
                        height: Math.max(2, Math.round((value.total / days.max) * 56)),
                        backgroundColor: value.p0 ? theme.error : value.p1 ? theme.warning : theme.textSecondary,
                        borderRadius: 2,
                      }}
                    />
                    <Text style={{ fontSize: 9, color: theme.textSecondary, marginTop: 4 }}>{day.slice(8, 10)}</Text>
                  </View>
                ))}
              </View>
              <Text style={{ fontSize: 11, color: theme.textSecondary, marginTop: theme.spacing.sm }}>
                Bar colour: red when the day had a P0, amber when it had a P1.
              </Text>
            </AdminPanel>
          </AdminSection>
        ) : null}

        {isLoading && groups.length === 0 ? (
          <AdminLoading shape="list" label="Loading app errors…" />
        ) : visible.length === 0 ? (
          <AdminEmpty
            icon="verified"
            title={filter === 'active' ? 'Nothing needs attention' : 'No failures in this view'}
            description={
              filter === 'active'
                ? 'No open, investigating or returning failures in the last 7 days.'
                : 'Try a different filter.'
            }
          />
        ) : (
          visible.map((group) => (
            <AdminPanel key={group.fingerprint}>
              <View style={styles.inline}>
                <AdminBadge label={group.priority} tone={priorityTone(group.priority)} />
                <AdminBadge label={group.category.replace(/_/g, ' ')} />
                {group.outcome === 'unknown' ? <AdminBadge label="outcome unknown" tone="warning" icon="help-outline" /> : null}
                <AdminBadge
                  label={group.regressed ? 'came back' : group.triageStatus}
                  tone={triageTone(group)}
                />
              </View>
              <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text, marginTop: theme.spacing.sm }}>
                {where(group)}
              </Text>
              <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }} selectable>
                {group.code}
              </Text>
              <Text style={{ fontSize: 13, color: theme.text, marginTop: theme.spacing.sm }}>
                {group.occurrences.toLocaleString()} time{group.occurrences === 1 ? '' : 's'} ·{' '}
                {group.affectedUsers.toLocaleString()} signed-in {group.affectedUsers === 1 ? 'person' : 'people'} · last{' '}
                {ago(group.lastSeen)}
                {group.occurrences24h ? ` · ${group.occurrences24h.toLocaleString()} in 24h` : ''}
              </Text>
              <Text style={{ fontSize: 11, color: theme.textSecondary, marginTop: 4 }}>
                First {formatDateTime(group.firstSeen)}
                {group.lastScreen ? ` · ${group.lastScreen}` : ''}
                {group.lastPlatform ? ` · ${group.lastPlatform}` : ''}
              </Text>
              {group.lastCorrelationId ? (
                <View style={[styles.inline, { marginTop: 4 }]}>
                  <MaterialIcons name="link" size={14} color={theme.textSecondary} />
                  <Text style={{ fontSize: 11, color: theme.textSecondary, fontFamily: 'monospace' }} selectable>
                    {group.lastCorrelationId}
                  </Text>
                </View>
              ) : null}
              {group.lastDiagnostic ? (
                <Text
                  style={{ fontSize: 11, color: theme.textSecondary, marginTop: theme.spacing.sm, fontFamily: 'monospace' }}
                  numberOfLines={3}
                  selectable
                >
                  {group.lastDiagnostic}
                </Text>
              ) : null}
              <View style={[styles.inline, { marginTop: theme.spacing.md, flexWrap: 'wrap' }]}>
                {group.triageStatus !== 'investigating' ? (
                  <AdminButton
                    label="Investigating"
                    variant="secondary"
                    icon="search"
                    loading={busy === group.fingerprint}
                    disabled={!!busy}
                    onPress={() => setTriage(group, 'investigating')}
                  />
                ) : null}
                {group.triageStatus !== 'resolved' || group.regressed ? (
                  <AdminButton
                    label="Resolved"
                    variant="secondary"
                    icon="check"
                    disabled={!!busy}
                    onPress={() => setTriage(group, 'resolved')}
                  />
                ) : null}
                {group.triageStatus !== 'ignored' ? (
                  <AdminButton
                    label="Ignore"
                    variant="secondary"
                    icon="visibility-off"
                    disabled={!!busy}
                    onPress={() => setTriage(group, 'ignored')}
                  />
                ) : null}
                {group.triageStatus !== 'open' && !group.regressed ? (
                  <AdminButton
                    label="Reopen"
                    variant="secondary"
                    icon="undo"
                    disabled={!!busy}
                    onPress={() => setTriage(group, 'open')}
                  />
                ) : null}
              </View>
            </AdminPanel>
          ))
        )}
      </ScrollView>
    </AdminScreen>
  );
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  tile: { flexBasis: '47%', flexGrow: 1 },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 4, height: 72 },
  barColumn: { flex: 1, alignItems: 'stretch', justifyContent: 'flex-end' },
});
