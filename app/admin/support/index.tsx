// app/admin/support/index.tsx - Admin Support Hub
import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AppTheme } from '../../../lib/themes/types';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import React, { useEffect, useMemo, useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../../components/admin/AdminHeader';
import { countOpenOpsAlerts } from '../../../lib/admin/opsAlertsClient';
import {
  consoleInfoRows,
  opsAlertsRow,
  type OpsAlertCountState,
} from '../../../lib/admin/supportHub';
import { SUPPORT_EMAIL } from '../../../lib/constants/support';
import { ROUTES } from '../../../lib/routes';

interface SupportLink {
  id: string;
  title: string;
  description: string;
  icon: keyof typeof MaterialIcons.glyphMap;
  route?: string;
  externalUrl?: string;
}

const supportLinks: SupportLink[] = [
  {
    id: 'help',
    title: 'Help Center',
    description: 'Browse documentation and FAQs',
    icon: 'help-outline',
    route: ROUTES.ADMIN.SUPPORT.HELP,
  },
  {
    id: 'feedback',
    title: 'Send Feedback',
    description: 'Report issues or suggest improvements',
    icon: 'feedback',
    route: ROUTES.ADMIN.SUPPORT.FEEDBACK,
  },
  {
    id: 'contact',
    title: 'Contact Support',
    description: SUPPORT_EMAIL,
    icon: 'email',
    externalUrl: `mailto:${SUPPORT_EMAIL}`,
  },
  {
    id: 'ops-alerts',
    title: 'Open ops alerts',
    description: 'Job health and edge failures that are still open',
    icon: 'monitor-heart',
    route: ROUTES.ADMIN.COMMAND_CENTER,
  },
];

// The "Quick Resources" tiles (Admin Documentation, API Reference, Release
// Notes, Security Guidelines) had no handler and pointed at nothing, and the
// "Emergency Support" card dialled tel:+1-555-BOUNTY. Both are removed rather
// than left looking like working links (UX-10).

export default function AdminSupportScreen() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const router = useRouter();

  // Real values only (UX-10): what this running app can verify about itself,
  // and the live count of open ops alerts. A failed read says so; it never
  // shows 0 or "Operational".
  const infoRows = useMemo(
    () =>
      consoleInfoRows({
        version: Constants.nativeAppVersion || Constants.expoConfig?.version,
        build:
          Constants.nativeBuildVersion ||
          (Constants.expoConfig as any)?.ios?.buildNumber ||
          (Constants.expoConfig as any)?.android?.versionCode,
        environment:
          process.env.EXPO_PUBLIC_ENVIRONMENT || (Constants.expoConfig?.extra as any)?.APP_ENV,
        supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
      }),
    []
  );
  const [opsAlerts, setOpsAlerts] = useState<OpsAlertCountState>({ kind: 'loading' });
  useEffect(() => {
    let cancelled = false;
    countOpenOpsAlerts()
      .then((count) => {
        if (!cancelled) setOpsAlerts({ kind: 'ok', count });
      })
      .catch(() => {
        if (!cancelled) setOpsAlerts({ kind: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const opsRow = opsAlertsRow(opsAlerts);
  const opsColor =
    opsRow.tone === 'ok'
      ? theme.success
      : opsRow.tone === 'error'
        ? theme.error
        : opsRow.tone === 'warning'
          ? theme.warning
          : theme.textSecondary;

  const handlePress = (item: SupportLink) => {
    if (item.route) {
      router.push(item.route as any);
    } else if (item.externalUrl) {
      Linking.openURL(item.externalUrl).catch(err => 
        console.error('Failed to open URL:', err)
      );
    }
  };

  return (
    <View style={styles.container}>
      <AdminHeader title="Support" backFallback={ROUTES.ADMIN.INDEX} />
      <ScrollView style={styles.scrollView} contentContainerStyle={styles.content}>
        {/* Main Support Links */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Get Help</Text>
          <View style={styles.linksContainer}>
            {supportLinks.map((item) => (
              <TouchableOpacity
                key={item.id}
                style={styles.linkCard}
                onPress={() => handlePress(item)}
              >
                <View style={styles.linkIcon}>
                  <MaterialIcons name={item.icon} size={28} color={theme.primary} />
                </View>
                <View style={styles.linkContent}>
                  <Text style={styles.linkTitle}>{item.title}</Text>
                  <Text style={styles.linkDescription}>{item.description}</Text>
                </View>
                <MaterialIcons 
                  name={item.externalUrl ? 'open-in-new' : 'chevron-right'} 
                  size={20} 
                  color={theme.textDisabled} 
                />
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* Admin Info: real values only (UX-10) */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>This app</Text>
          <View style={styles.infoCard}>
            {infoRows.map((row) => (
              <View key={row.id} style={styles.infoRow}>
                <Text style={styles.infoLabel}>{row.label}</Text>
                <Text style={styles.infoValue}>{row.value}</Text>
              </View>
            ))}
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>Open ops alerts</Text>
              <Text
                style={[styles.infoValue, { color: opsColor }]}
                accessibilityLabel={`Open ops alerts: ${opsRow.text}`}
              >
                {opsRow.text}
              </Text>
            </View>
          </View>
        </View>

        {/* Bottom padding */}
        <View style={{ height: 40 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  section: {
    marginBottom: 24,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 12,
  },
  linksContainer: {
    gap: 12,
  },
  linkCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    ...theme.insetBorder, // pressed-in edge: dark top → light bottom
    gap: 16,
  },
  linkIcon: {
    width: 48,
    height: 48,
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  linkContent: {
    flex: 1,
  },
  linkTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: theme.text,
    marginBottom: 4,
  },
  linkDescription: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  infoCard: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    ...theme.insetBorder, // pressed-in edge: dark top → light bottom
    gap: 12,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  infoLabel: {
    fontSize: 14,
    color: theme.textSecondary,
  },
  infoValue: {
    fontSize: 14,
    color: theme.text,
    fontWeight: '500',
  },
});
