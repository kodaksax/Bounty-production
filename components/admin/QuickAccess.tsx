// components/admin/QuickAccess.tsx — icon grid to the busiest admin pages,
// each with a badge for the work waiting there.
import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import { ROUTES } from '../../lib/routes';
import { ReportCard } from './AlertReportCard';
import { withAlpha } from './AdminUI';

type IconName = keyof typeof MaterialIcons.glyphMap;

const SHORTCUTS: { label: string; icon: IconName; route: string }[] = [
  { label: 'Today', icon: 'inbox', route: ROUTES.ADMIN.TODAY },
  { label: 'Disputes', icon: 'gavel', route: ROUTES.ADMIN.DISPUTES },
  { label: 'Moderation', icon: 'shield', route: ROUTES.ADMIN.MODERATION },
  { label: 'Reports', icon: 'report', route: ROUTES.ADMIN.REPORTS },
  { label: 'Balances', icon: 'sync-alt', route: ROUTES.ADMIN.BALANCE_RECONCILIATION },
  { label: 'Payouts', icon: 'build-circle', route: ROUTES.ADMIN.WITHDRAWAL_RECOVERY },
  { label: 'Users', icon: 'people', route: ROUTES.ADMIN.USERS },
  { label: 'Bounties', icon: 'work', route: ROUTES.ADMIN.BOUNTIES },
];

export function QuickAccess({
  counts,
  incomplete,
  onOpen,
}: {
  /** Waiting items by destination route. */
  counts: Record<string, number>;
  /** True when a source could not be read, so a missing badge is not a zero. */
  incomplete: boolean;
  onOpen: (route: string) => void;
}) {
  const { theme } = useAppTheme();
  return (
    <ReportCard
      title="Quick access"
      subtitle={incomplete ? 'Some sources were not read, so counts may be low' : 'Badges show items waiting'}
    >
      <View style={styles.grid}>
        {SHORTCUTS.map((s) => {
          const count = counts[s.route] ?? 0;
          return (
            <TouchableOpacity
              key={s.route}
              onPress={() => onOpen(s.route)}
              accessibilityRole="link"
              accessibilityLabel={count ? `Open ${s.label}, ${count} waiting` : `Open ${s.label}`}
              style={styles.cell}
            >
              <View
                style={[
                  styles.icon,
                  { backgroundColor: withAlpha(theme.primary, 0.12), borderRadius: theme.radius.lg },
                ]}
              >
                <MaterialIcons name={s.icon} size={24} color={theme.primary} />
                {count > 0 ? (
                  <View style={[styles.badge, { backgroundColor: theme.error }]}>
                    <Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text>
                  </View>
                ) : null}
              </View>
              <Text style={{ fontSize: 12, color: theme.text }} numberOfLines={1}>
                {s.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </ReportCard>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', paddingVertical: 8 },
  cell: { width: '25%', alignItems: 'center', gap: 6, paddingVertical: 8 },
  icon: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  badge: {
    position: 'absolute',
    top: -6,
    right: -8,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
});
