// First posters who deleted their first bounty within an hour, at the top of
// Today. See lib/admin/firstPosterRecoveryClient.ts. Shows nothing at all when
// there is nobody to follow up with, and says so when it couldn't check.
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  CONTACT_CHANNELS,
  CONTACT_CHANNEL_LABEL,
  fetchFirstPosterRecoveries,
  sinceThenText,
  updateFirstPosterRecovery,
  type ContactChannel,
  type FirstPosterRecovery,
} from '../../lib/admin/firstPosterRecoveryClient';
import { ROUTES } from '../../lib/routes';
import { trackFounderOutreachCompleted } from '../../lib/services/focus-analytics';
import { AdminBadge, AdminButton, AdminErrorBanner, AdminFilterChips, AdminPanel, AdminSection, formatDateTime } from './AdminUI';

const HOUR_MS = 60 * 60 * 1000;

/** `reloadKey` changes when the parent screen is refreshed. */
export function FirstPosterRecoverySection({ reloadKey }: { reloadKey: unknown }) {
  const [rows, setRows] = useState<FirstPosterRecovery[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await fetchFirstPosterRecoveries());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  const shown = (rows ?? []).filter((r) => r.status !== 'dismissed');
  if (!error && shown.length === 0) return null;

  return (
    <AdminSection title="First posters who left">
      {error ? <AdminErrorBanner message={`Couldn't check first posters: ${error}`} onRetry={load} /> : null}
      {shown.map((r) => (
        <RecoveryCard key={r.id} recovery={r} onChanged={load} />
      ))}
    </AdminSection>
  );
}

function RecoveryCard({ recovery: r, onChanged }: { recovery: FirstPosterRecovery; onChanged: () => Promise<void> }) {
  const { theme } = useAppTheme();
  const router = useRouter();
  const [recording, setRecording] = useState(false);
  const [channel, setChannel] = useState<ContactChannel>('email');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'contacted' | 'dismissed' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (status: 'contacted' | 'dismissed') => {
    if (busy) return;
    setBusy(status);
    setError(null);
    try {
      await updateFirstPosterRecovery(r.id, status, status === 'contacted' ? { channel, note } : {});
      if (status === 'contacted') {
        trackFounderOutreachCompleted({
          recoveryId: r.id,
          channel,
          hoursSinceDeleted: Math.max(0, Math.round((Date.now() - Date.parse(r.deletedAt)) / HOUR_MS)),
        });
      }
      setRecording(false);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const facts = [
    r.huntersNotified != null ? `${r.huntersNotified} ${r.huntersNotified === 1 ? 'hunter' : 'hunters'} told` : null,
    r.applications != null ? `${r.applications} ${r.applications === 1 ? 'application' : 'applications'}` : null,
  ].filter(Boolean);

  return (
    <AdminPanel style={{ gap: theme.spacing.sm }}>
      <View style={styles.inline}>
        <MaterialIcons name="person-off" size={20} color={r.status === 'open' ? theme.warning : theme.textSecondary} />
        <Text style={{ fontSize: 15, fontWeight: '700', color: theme.text, flex: 1 }}>
          {r.username ? `@${r.username}` : 'New poster'}
        </Text>
        {r.status === 'contacted' ? <AdminBadge label="contacted" tone="success" /> : <AdminBadge label="follow up" tone="warning" />}
      </View>
      <Text style={{ fontSize: 14, color: theme.text, lineHeight: 20 }}>
        Deleted their first bounty{r.title ? ` "${r.title}"` : ''} {r.minutesLive === 1 ? '1 minute' : `${r.minutesLive} minutes`} after
        posting it.
      </Text>
      <Text style={{ fontSize: 13, color: theme.textSecondary, lineHeight: 18 }}>
        {[formatDateTime(r.deletedAt), ...facts].join(' · ')}
        {'\n'}
        {sinceThenText(r)}
        {r.chargedAtPost ? '\nIt was to be paid when posting, so a failed payment may have removed it.' : ''}
        {r.backfilled ? '\nFrom before this list existed, so an admin may have deleted it.' : ''}
      </Text>
      {r.status === 'contacted' && r.contactChannel ? (
        <Text style={{ fontSize: 13, color: theme.textSecondary, lineHeight: 18 }}>
          {CONTACT_CHANNEL_LABEL[r.contactChannel]}, {formatDateTime(r.contactedAt)}
          {r.note ? `\n${r.note}` : ''}
        </Text>
      ) : null}
      {error ? <Text style={{ fontSize: 13, color: theme.error }}>{error}</Text> : null}

      {recording ? (
        <View style={{ gap: theme.spacing.sm }}>
          <AdminFilterChips
            options={CONTACT_CHANNELS}
            value={channel}
            onChange={setChannel}
            labelFor={(c) => CONTACT_CHANNEL_LABEL[c]}
          />
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="What did they say? (optional)"
            placeholderTextColor={theme.textDisabled}
            multiline
            maxLength={500}
            accessibilityLabel="Note about the contact"
            style={{
              minHeight: 64,
              borderWidth: 1,
              borderColor: theme.border,
              borderRadius: theme.radius.md,
              padding: theme.spacing.md,
              color: theme.text,
              fontSize: 14,
              textAlignVertical: 'top',
            }}
          />
          <View style={styles.buttons}>
            <AdminButton label="Cancel" variant="secondary" onPress={() => setRecording(false)} style={styles.button} />
            <AdminButton label="Save" loading={busy === 'contacted'} onPress={() => void save('contacted')} style={styles.button} />
          </View>
        </View>
      ) : (
        <View style={styles.buttons}>
          <AdminButton
            label="Open profile"
            variant="secondary"
            onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(r.posterId) as never)}
            style={styles.button}
          />
          {r.status === 'open' ? (
            <>
              <AdminButton
                label="Dismiss"
                variant="secondary"
                loading={busy === 'dismissed'}
                onPress={() => void save('dismissed')}
                style={styles.button}
              />
              <AdminButton label="I contacted them" onPress={() => setRecording(true)} style={styles.button} />
            </>
          ) : null}
        </View>
      )}
    </AdminPanel>
  );
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { flexGrow: 1 },
});
