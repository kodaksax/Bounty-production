// Small pieces shared by the admin user page's tabs (UX-08).
import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import { deliveryText, type NoticeDelivery, type Section } from '../../../lib/admin/userOverviewClient';
import { AdminPanel, formatRelative } from '../AdminUI';
import { CouldntCheck } from '../bounty-case/CaseParts';

export { CaseNote, CouldntCheck, EmptyNote } from '../bounty-case/CaseParts';

type IconName = keyof typeof MaterialIcons.glyphMap;

/** Renders a section, or "Couldn't check <source>" when its read failed. */
export function WithSection<T>({
  section,
  source,
  children,
}: {
  section: Section<T>;
  source: string;
  children: (data: T) => React.ReactNode;
}) {
  if (!section.ok) return <CouldntCheck source={source} />;
  return <>{children(section.data)}</>;
}

/** A row of numbers. `value: null` shows "—" (not counted), never 0. */
export function Stats({ items }: { items: { label: string; value: number | string | null; tone?: 'warning' | 'error' }[] }) {
  const { theme } = useAppTheme();
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: theme.spacing.md }}>
      {items.map((it) => (
        <View
          key={it.label}
          style={{
            flexGrow: 1,
            flexBasis: '30%',
            minWidth: 96,
            backgroundColor: theme.surface,
            borderRadius: theme.radius.md,
            borderWidth: 1,
            borderColor: theme.border,
            paddingVertical: 10,
            paddingHorizontal: 12,
          }}
          accessible
          accessibilityLabel={`${it.label}: ${it.value ?? 'not counted'}`}
        >
          <Text
            style={{
              fontSize: 18,
              fontWeight: '700',
              color: it.tone === 'error' ? theme.error : it.tone === 'warning' ? theme.warning : theme.text,
            }}
          >
            {it.value == null ? '—' : typeof it.value === 'number' ? it.value.toLocaleString() : it.value}
          </Text>
          <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>{it.label}</Text>
        </View>
      ))}
    </View>
  );
}

/** One line in a list: title, a muted second line, an optional right side. */
export function Line({
  title,
  sub,
  right,
  icon,
  onPress,
  last,
}: {
  title: string;
  sub?: string | null;
  right?: React.ReactNode;
  icon?: IconName;
  onPress?: () => void;
  last?: boolean;
}) {
  const { theme } = useAppTheme();
  const body = (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 10,
        borderBottomWidth: last ? 0 : 1,
        borderBottomColor: theme.border,
      }}
    >
      {icon ? <MaterialIcons name={icon} size={18} color={theme.textSecondary} /> : null}
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 14, color: theme.text }} numberOfLines={2}>
          {title}
        </Text>
        {sub ? (
          <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2, lineHeight: 17 }}>{sub}</Text>
        ) : null}
      </View>
      {typeof right === 'string' ? (
        <Text style={{ fontSize: 13, color: theme.textSecondary }}>{right}</Text>
      ) : (
        right ?? null
      )}
      {onPress ? <MaterialIcons name="chevron-right" size={20} color={theme.textDisabled} /> : null}
    </View>
  );
  if (!onPress) return body;
  return (
    <TouchableOpacity onPress={onPress} accessibilityRole="link" accessibilityLabel={title}>
      {body}
    </TouchableOpacity>
  );
}

export function ListPanel({ children }: { children: React.ReactNode }) {
  return <AdminPanel style={{ paddingVertical: 0 }}>{children}</AdminPanel>;
}

/** "Delivered to their phone · seen in the app" for one notice. */
export function DeliveryLine({ delivery }: { delivery: NoticeDelivery | null }) {
  const { theme } = useAppTheme();
  const { text, tone } = deliveryText(delivery);
  const color =
    tone === 'success' ? theme.success : tone === 'error' ? theme.error : tone === 'warning' ? theme.warning : theme.info;
  const icon: IconName =
    tone === 'success' ? 'mark-email-read' : tone === 'error' ? 'error-outline' : tone === 'warning' ? 'warning-amber' : 'schedule';
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 }}>
      <MaterialIcons name={icon} size={14} color={color} />
      <Text style={{ fontSize: 12, color, flexShrink: 1 }}>{text}</Text>
    </View>
  );
}

export function when(value: string | null | undefined): string {
  return value ? formatRelative(value) : '—';
}

/** App words for raw statuses; the DB term stays on hover/long-press via the label. */
export const JOB_STATUS_WORD: Record<string, string> = {
  open: 'Taking offers',
  in_progress: 'Helper working',
  cancellation_requested: 'Cancel asked',
  completed: 'Done',
  cancelled: 'Cancelled',
  archived: 'Archived',
  expired: 'Expired',
};

export const OFFER_STATUS_WORD: Record<string, string> = {
  pending: 'Waiting',
  accepted: 'Hired',
  rejected: 'Not chosen',
};

export const REJECTION_WORD: Record<string, string> = {
  poster: 'poster declined',
  system_expiry: 'expired',
  system_poster_absent: 'poster went quiet',
  system_bounty_closed: 'job closed',
};
