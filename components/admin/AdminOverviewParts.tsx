// components/admin/AdminOverviewParts.tsx — pieces shared by the Dashboard
// and the Command Center that render admin_overview() / the funnel.
import { MaterialIcons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  classSecondary,
  formatUtcRange,
  metricValue,
  unavailableLabel,
  verifiedCompletionRate,
  type AdminFunnel,
  type AdminOverview,
  type AttentionBand,
} from '../../lib/admin/adminOverviewClient';
import { AdminMetricTile, AdminPanel, formatMoney, withAlpha } from './AdminUI';

type IconName = keyof typeof MaterialIcons.glyphMap;

/**
 * One admin_overview() number as a tile. A failed source renders
 * "Couldn't check <source>"; a classed metric gets the internal count as a
 * muted second number.
 */
export function OverviewTile({
  overview,
  metric,
  label,
  icon,
  money,
  hint,
  tone,
  onPress,
}: {
  overview: AdminOverview | null;
  metric: string;
  label: string;
  icon: IconName;
  money?: boolean;
  hint?: string;
  tone?: (value: number) => 'neutral' | 'success' | 'warning' | 'error';
  onPress?: () => void;
}) {
  const value = metricValue(overview, metric);
  const unavailable = unavailableLabel(overview, metric);
  const fmt = money ? (n: number) => formatMoney(n) : (n: number) => n.toLocaleString();
  return (
    <AdminMetricTile
      label={label}
      value={value == null ? '—' : fmt(value)}
      icon={icon}
      unavailable={unavailable}
      secondary={classSecondary(overview, metric, fmt)}
      hint={hint}
      tone={value != null && tone ? tone(value) : 'neutral'}
      onPress={onPress}
    />
  );
}

const TOP_ROWS = 5;

/** The "Needs attention" band: waiting items, sources that failed, and an empty state that names every source checked. */
export function AttentionBandView({
  band,
  windowLabel,
  onOpen,
  onRetry,
}: {
  band: AttentionBand;
  windowLabel: string;
  onOpen: (route: string) => void;
  onRetry: () => void;
}) {
  const { theme } = useAppTheme();

  const row = (
    key: string,
    color: string,
    icon: IconName,
    text: React.ReactNode,
    a11y: string,
    onPress?: () => void,
    /** Share of the largest count, 0 to 1. Omit for rows with no count. */
    share?: number
  ) => {
    const style = [
      styles.suiteRow,
      {
        backgroundColor: theme.surface,
        borderColor: theme.border,
        borderRadius: theme.radius.md,
        padding: theme.spacing.md,
        marginBottom: theme.spacing.sm,
      },
    ];
    const body = (
      <>
        <View style={styles.row}>
          <MaterialIcons name={icon} size={20} color={color} />
          <Text style={[styles.rowText, { color: theme.text }]}>{text}</Text>
          {onPress ? <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} /> : null}
        </View>
        {share == null ? null : (
          <View style={[styles.track, { backgroundColor: withAlpha(color, 0.15) }]}>
            <View style={[styles.bar, { backgroundColor: color, width: `${Math.max(share * 100, 3)}%` }]} />
          </View>
        )}
      </>
    );
    return onPress ? (
      <TouchableOpacity key={key} onPress={onPress} accessibilityRole="button" accessibilityLabel={a11y} style={style}>
        {body}
      </TouchableOpacity>
    ) : (
      <View key={key} accessibilityLabel={a11y} style={style}>
        {body}
      </View>
    );
  };

  const largest = Math.max(1, ...band.items.map((i) => i.count));

  const [showAll, setShowAll] = useState(false);

  // Critical before warnings, then the largest count first.
  const sorted = [...band.items].sort(
    (a, b) => Number(b.tone === 'error') - Number(a.tone === 'error') || b.count - a.count
  );

  return (
    <>
      {(showAll ? sorted : sorted.slice(0, TOP_ROWS)).map((item) => {
        const color = item.tone === 'error' ? theme.error : theme.warning;
        const noun = item.count === 1 ? item.singular : item.plural;
        const when = item.windowed ? ` · ${windowLabel.toLowerCase()}` : '';
        return row(
          item.id,
          color,
          'error-outline',
          <>
            <Text style={{ fontWeight: '700' }}>{item.count.toLocaleString()}</Text> {noun}
            {when}
          </>,
          `${item.count} ${noun}${when}`,
          item.route ? () => onOpen(item.route) : undefined,
          item.count / largest
        );
      })}

      {sorted.length > TOP_ROWS ? (
        <TouchableOpacity
          onPress={() => setShowAll((v) => !v)}
          accessibilityRole="button"
          style={styles.showAll}
        >
          <Text style={{ color: theme.primary, fontSize: 14, fontWeight: '700' }}>
            {showAll ? 'Show fewer' : `Show all ${sorted.length}`}
          </Text>
        </TouchableOpacity>
      ) : null}

      {band.failed.map((f) =>
        row(
          `failed-${f.source}`,
          theme.warning,
          'help-outline',
          <>Couldn&apos;t check {f.label}. Tap to retry.</>,
          `Couldn't check ${f.label}`,
          onRetry
        )
      )}

      {band.items.length === 0 && band.failed.length === 0 ? (
        <AdminPanel>
          <View style={styles.inline}>
            <MaterialIcons name="check-circle-outline" size={20} color={theme.success} />
            <Text style={{ color: theme.textSecondary, fontSize: 14, flex: 1, lineHeight: 20 }}>
              Nothing waiting. Checked: {band.checked.join(', ')}.
            </Text>
          </View>
        </AdminPanel>
      ) : band.items.length === 0 ? (
        <Text style={{ color: theme.textSecondary, fontSize: 12, marginBottom: theme.spacing.sm }}>
          Nothing waiting in the sources that could be read.
        </Text>
      ) : null}
    </>
  );
}

const STAGE_LABEL: Record<string, string> = {
  published: 'Published',
  removed: 'Removed by moderation',
  legit: 'Left after moderation',
  got_offer: 'Got an offer',
  hired: 'Helper hired',
  submitted: 'Work submitted',
  approved: 'Poster approved',
  paid: 'Paid (verified completion)',
};

/**
 * The central metric: what share of bounties published in the window reached
 * a verified completion. Moderation removals are their own line and are not
 * part of the denominator.
 */
export function CompletionFunnelPanel({ funnel }: { funnel: AdminFunnel }) {
  const { theme } = useAppTheme();
  const legit = funnel.stages.legit.value;
  const rate = verifiedCompletionRate(funnel);
  const order = ['published', 'removed', 'legit', 'got_offer', 'hired', 'submitted', 'approved', 'paid'] as const;

  return (
    <AdminPanel>
      <Text style={{ fontSize: 13, color: theme.textSecondary, marginBottom: theme.spacing.sm }}>
        {rate == null
          ? 'No bounties left after moderation in this window.'
          : `${Math.round(rate * 1000) / 10}% of bounties left after moderation reached a verified completion.`}
      </Text>
      {order.map((stage, i) => {
        const m = funnel.stages[stage];
        const isRemoved = stage === 'removed';
        const isBase = stage === 'published' || stage === 'removed';
        const pct = !isBase && legit > 0 ? Math.round((m.value / legit) * 100) : null;
        return (
          <View
            key={stage}
            style={[
              styles.funnelRow,
              {
                paddingVertical: theme.spacing.sm,
                borderBottomWidth: i === order.length - 1 ? 0 : StyleSheet.hairlineWidth,
                borderBottomColor: theme.border,
              },
            ]}
            accessibilityLabel={`${STAGE_LABEL[stage]}: ${m.value}, internal ${m.internal}`}
          >
            <Text
              style={{
                flex: 1,
                fontSize: 14,
                color: isRemoved ? theme.warning : theme.text,
                fontWeight: stage === 'paid' ? '700' : '400',
                paddingLeft: isBase ? 0 : 12,
              }}
            >
              {STAGE_LABEL[stage]}
            </Text>
            <Text style={{ fontSize: 14, fontWeight: '600', color: theme.text, width: 48, textAlign: 'right' }}>
              {m.value.toLocaleString()}
            </Text>
            <Text style={{ fontSize: 12, color: theme.textSecondary, width: 44, textAlign: 'right' }}>
              {pct == null ? '' : `${pct}%`}
            </Text>
            <Text style={{ fontSize: 12, color: theme.textSecondary, width: 76, textAlign: 'right' }}>
              internal {m.internal.toLocaleString()}
            </Text>
          </View>
        );
      })}
      <Text style={{ fontSize: 11, color: theme.textSecondary, marginTop: theme.spacing.sm, lineHeight: 16 }}>
        Percentages are of bounties left after moderation. Each step is counted on its own. Verified = a
        helper other than the poster was hired, the poster approved, and the money was released (or it was
        an honor bounty). Bounties from deleted accounts: {funnel.stages.published.unknown.toLocaleString()},
        not counted above. {formatUtcRange(funnel.window.from, funnel.window.to)}.
      </Text>
    </AdminPanel>
  );
}

const styles = StyleSheet.create({
  showAll: { alignItems: 'center', paddingVertical: 10, marginBottom: 8 },
  suiteRow: { borderWidth: 1, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  bar: { height: 8, borderRadius: 4 },
  rowText: { flex: 1, fontSize: 15 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  funnelRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
});
