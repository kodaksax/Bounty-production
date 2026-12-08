// app/admin/settings/general.tsx - Admin console preferences
//
// Rewritten. Previously this screen held seven preferences in component state
// and its "Save Settings" button showed "Your preferences have been updated
// successfully." without writing anything anywhere. Nothing consumed any of
// the values and they were discarded on unmount.
//
// Now: every preference on this screen is persisted (lib/admin/adminPreferences.ts)
// and read by a real consumer. Preferences that had no consumer and no way to
// get one were removed rather than left as decoration:
//   - "Dark Mode" is now the app's actual theme control, not a dead switch.
//   - "Show archived bounties" duplicated the Bounties status filter.
//   - "Timezone" had no formatting code reading it anywhere in the app.
import React, { useCallback } from 'react';
import { ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { AdminHeader } from '../../../components/admin/AdminHeader';
import { errorMessage, useAdminSheet } from '../../../components/admin/ConfirmSheet';
import {
  AdminButton,
  AdminLoading,
  AdminPanel,
  AdminRow,
  AdminScreen,
  AdminSection,
} from '../../../components/admin/AdminUI';
import { useAppTheme } from '../../../hooks/use-app-theme';
import {
  ADMIN_AUTO_REFRESH_OPTIONS,
  ADMIN_PAGE_SIZE_OPTIONS,
  useAdminPreferences,
  type AdminAutoRefreshOption,
  type AdminPageSizeOption,
} from '../../../lib/admin/adminPreferences';
import { ROUTES } from '../../../lib/routes';
import { ADMIN_BOUNTY_STATUSES, type AdminBountyStatus } from '../../../lib/types-admin';

function describeAutoRefresh(seconds: number): string {
  if (seconds === 0) return 'Off';
  if (seconds < 60) return `Every ${seconds}s`;
  return `Every ${seconds / 60} min`;
}

export default function AdminGeneralSettingsScreen() {
  const { theme, mode, setTheme } = useAppTheme();
  const { preferences, isLoading, update, reset } = useAdminPreferences();
  const sheet = useAdminSheet();

  // Writes happen on change. There is no separate Save button precisely
  // because the old one is what made the screen dishonest.
  const apply = useCallback(
    async (patch: Parameters<typeof update>[0]) => {
      try {
        await update(patch);
      } catch (err) {
        sheet.notify({
          tone: 'error',
          title: 'Preference not saved',
          message: errorMessage(err, 'The preference could not be written to this device.'),
        });
      }
    },
    [update, sheet]
  );

  const pickPageSize = useCallback(async () => {
    const size = await sheet.choose<AdminPageSizeOption>({
      title: 'Rows per page',
      body: 'How many rows should each admin list load at a time?',
      options: ADMIN_PAGE_SIZE_OPTIONS.map((value) => ({
        value: value as AdminPageSizeOption,
        label: String(value),
      })),
    });
    if (size != null) void apply({ pageSize: size });
  }, [apply, sheet]);

  const pickAutoRefresh = useCallback(async () => {
    const seconds = await sheet.choose<AdminAutoRefreshOption>({
      title: 'Dashboard auto-refresh',
      body: 'How often should the dashboard reload its metrics?',
      options: ADMIN_AUTO_REFRESH_OPTIONS.map((value) => ({
        value: value as AdminAutoRefreshOption,
        label: describeAutoRefresh(value),
      })),
    });
    if (seconds != null) void apply({ autoRefreshSeconds: seconds });
  }, [apply, sheet]);

  const pickDefaultStatus = useCallback(async () => {
    // Eight options: the old Android alert showed the first three.
    const status = await sheet.choose<AdminBountyStatus | 'all'>({
      title: 'Default bounty filter',
      body: 'Which status should the Bounties screen open on?',
      options: [
        { value: 'all', label: 'All' },
        ...ADMIN_BOUNTY_STATUSES.map((value) => ({
          value: value as AdminBountyStatus,
          label: value.replace(/_/g, ' '),
        })),
      ],
    });
    if (status != null) void apply({ defaultBountyStatus: status });
  }, [apply, sheet]);

  const pickTheme = useCallback(async () => {
    const next = await sheet.choose<'system' | 'light' | 'dark'>({
      title: 'Appearance',
      body: 'The console follows the app theme.',
      options: [
        { value: 'system', label: 'System' },
        { value: 'light', label: 'Light' },
        { value: 'dark', label: 'Dark' },
      ],
    });
    if (next != null) setTheme(next);
  }, [setTheme, sheet]);

  const confirmReset = useCallback(async () => {
    const ok = await sheet.confirm({
      title: 'Reset preferences?',
      body: 'Restore every console preference on this device to its default.',
      confirmLabel: 'Reset',
      destructive: true,
    });
    if (!ok) return;
    try {
      await reset();
      sheet.notify({
        tone: 'success',
        title: 'Preferences reset',
        message: 'Console preferences are back to their defaults.',
      });
    } catch (err) {
      sheet.notify({
        tone: 'error',
        title: 'Reset failed',
        message: errorMessage(err, 'Preferences could not be reset.'),
      });
    }
  }, [reset, sheet]);

  if (isLoading) {
    return (
      <AdminScreen>
        <AdminHeader title="Console Preferences" showBack backFallback={ROUTES.ADMIN.SETTINGS.INDEX} />
        <AdminLoading label="Loading preferences…" />
      </AdminScreen>
    );
  }

  return (
    <AdminScreen>
      <AdminHeader
        title="Console Preferences"
        showBack
        backFallback={ROUTES.ADMIN.SETTINGS.INDEX}
      />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}>
        <Text
          style={{
            fontSize: 13,
            color: theme.textSecondary,
            lineHeight: 19,
            marginBottom: theme.spacing.xl,
          }}
        >
          These preferences apply to this device only and take effect immediately — there is
          nothing to save.
        </Text>

        <AdminSection title="Appearance">
          <AdminPanel>
            <AdminRow
              label="Theme"
              value={mode === 'system' ? 'System' : mode === 'light' ? 'Light' : 'Dark'}
              icon="brightness-6"
              onPress={pickTheme}
            />
            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, color: theme.text }}>Compact rows</Text>
                <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
                  Fit more records on screen in list views
                </Text>
              </View>
              <Switch
                value={preferences.compactRows}
                onValueChange={(next) => void apply({ compactRows: next })}
                trackColor={{ false: theme.surfaceSecondary, true: theme.primary }}
                thumbColor="#FFFFFF"
                accessibilityLabel="Compact rows"
              />
            </View>
          </AdminPanel>
        </AdminSection>

        <AdminSection title="Data loading">
          <AdminPanel>
            <AdminRow
              label="Rows per page"
              value={preferences.pageSize}
              icon="format-list-numbered"
              onPress={pickPageSize}
            />
            <AdminRow
              label="Dashboard auto-refresh"
              value={describeAutoRefresh(preferences.autoRefreshSeconds)}
              icon="autorenew"
              onPress={pickAutoRefresh}
            />
            <AdminRow
              label="Default bounty filter"
              value={
                preferences.defaultBountyStatus === 'all'
                  ? 'All'
                  : preferences.defaultBountyStatus.replace(/_/g, ' ')
              }
              icon="filter-list"
              onPress={pickDefaultStatus}
              last
            />
          </AdminPanel>
        </AdminSection>

        <AdminSection title="Reset">
          <AdminButton
            label="Reset to defaults"
            icon="restore"
            variant="secondary"
            onPress={confirmReset}
          />
        </AdminSection>

        <Text style={{ fontSize: 12, color: theme.textDisabled, textAlign: 'center' }}>
          Signed in as an administrator. Account-level security lives under Settings → Security.
        </Text>
      </ScrollView>
    </AdminScreen>
  );
}

const styles = StyleSheet.create({
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
  },
});
