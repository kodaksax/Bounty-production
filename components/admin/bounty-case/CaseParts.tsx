// Small pieces shared by the admin bounty case file's tabs.
import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { IdCheckState } from '../../../lib/admin/bountyCaseClient';
import { AdminBadge, AdminPanel, withAlpha } from '../AdminUI';

type IconName = keyof typeof MaterialIcons.glyphMap;

/** "Couldn't check <source>": a failed read is never shown as nothing or 0. */
export function CouldntCheck({ source }: { source: string }) {
  const { theme } = useAppTheme();
  return (
    <AdminPanel>
      <Text style={{ fontSize: 14, color: theme.warning }}>Couldn&apos;t check {source}.</Text>
    </AdminPanel>
  );
}

export function EmptyNote({ text }: { text: string }) {
  const { theme } = useAppTheme();
  return (
    <AdminPanel>
      <Text style={{ fontSize: 14, color: theme.textSecondary, lineHeight: 20 }}>{text}</Text>
    </AdminPanel>
  );
}

/** A tinted note, for things the operator should read before acting. */
export function CaseNote({
  tone = 'warning',
  icon = 'info-outline',
  children,
}: {
  tone?: 'warning' | 'info' | 'error';
  icon?: IconName;
  children: React.ReactNode;
}) {
  const { theme } = useAppTheme();
  const color = tone === 'error' ? theme.error : tone === 'info' ? theme.info : theme.warning;
  return (
    <View
      style={{
        flexDirection: 'row',
        gap: 10,
        padding: theme.spacing.lg,
        borderRadius: theme.radius.lg,
        borderWidth: 1,
        borderColor: withAlpha(color, 0.35),
        backgroundColor: withAlpha(color, 0.1),
        marginBottom: theme.spacing.md,
      }}
    >
      <MaterialIcons name={icon} size={20} color={color} />
      <View style={{ flex: 1 }}>
        {typeof children === 'string' ? (
          <Text style={{ fontSize: 13, color: theme.text, lineHeight: 18 }}>{children}</Text>
        ) : (
          children
        )}
      </View>
    </View>
  );
}

/** The ID check, in the same four states the user screens use (UX-02). */
export function IdCheckBadge({ state }: { state: IdCheckState | null | undefined }) {
  if (!state) return <AdminBadge label="ID: couldn't check" tone="neutral" icon="help-outline" />;
  switch (state) {
    case 'trusted':
      return <AdminBadge label="ID checked · trusted" tone="success" icon="verified-user" />;
    case 'verified':
      return <AdminBadge label="ID checked" tone="success" icon="verified" />;
    case 'pending':
      return <AdminBadge label="ID check in progress" tone="info" icon="hourglass-empty" />;
    default:
      return <AdminBadge label="No ID check" tone="neutral" icon="person-outline" />;
  }
}

/** "3h", "2d 4h", "40d". */
export function formatAge(hours: number | null | undefined): string | null {
  if (hours == null || !Number.isFinite(hours)) return null;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  const d = Math.floor(hours / 24);
  if (d >= 10) return `${d}d`;
  const h = Math.round(hours - d * 24);
  return h ? `${d}d ${h}h` : `${d}d`;
}

export function hoursUntil(iso: string | null | undefined, now: Date = new Date()): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : (t - now.getTime()) / 3_600_000;
}

export function SmallLabel({ children }: { children: string }) {
  const { theme } = useAppTheme();
  return (
    <Text
      style={{
        fontSize: 12,
        fontWeight: '700',
        color: theme.textSecondary,
        marginTop: theme.spacing.md,
        letterSpacing: 0.4,
      }}
    >
      {children.toUpperCase()}
    </Text>
  );
}
