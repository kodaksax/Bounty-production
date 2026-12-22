/**
 * The person's conversations with the Bounty team (PostHog Support), newest
 * first, with unread replies marked. Signed in, this is every conversation on
 * the account from any device; as a guest, the ones started on this device.
 *
 * When the chat is unavailable it renders `fallback` (the email form).
 */
import { MaterialIcons } from '@expo/vector-icons';
import { SettingsScreenHeader } from 'components/ui/settings-screen-header';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { analyticsService } from '../../lib/services/analytics-service';
import {
  supportService,
  toSupportError,
  type SupportEntryPoint,
  type SupportService,
  type SupportTicket,
} from '../../lib/services/support-service';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { splitContext } from './support-thread';
import { JobRecordsSkeleton } from '../ui/skeleton-loaders';

export interface SupportInboxProps {
  entryPoint: SupportEntryPoint;
  onBack: () => void;
  onOpenTicket: (ticketId: string) => void;
  onNewConversation: () => void;
  fallback?: React.ReactNode;
  service?: SupportService;
  /** Bumped by the route on focus so returning from a conversation refreshes unread state. */
  refreshKey?: number;
}

const STATUS_LABEL: Record<string, string> = {
  new: 'Sent',
  open: 'Open',
  pending: 'Waiting for your reply',
  on_hold: 'On hold',
  resolved: 'Resolved',
};

function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  if (days < 1 && d.toDateString() === new Date().toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function SupportInbox({ entryPoint, onBack, onOpenTicket, onNewConversation, fallback, service = supportService, refreshKey = 0 }: SupportInboxProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'unavailable'>('loading');
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // support_opened once per mount, not once per refresh.
  const opened = useRef(false);

  const load = useCallback(async () => {
    const st = await service.status();
    if (!opened.current) {
      opened.current = true;
      analyticsService.trackEvent('support_opened', {
        entry_point: entryPoint,
        surface: 'inbox',
        available: st.available,
        mode: st.mode ?? null,
        unread_count: st.unread_count ?? 0,
      });
    }
    if (!st.available) {
      setState('unavailable');
      return;
    }
    try {
      setTickets(await service.tickets());
      setError(null);
      setState('ready');
    } catch (err) {
      const e = toSupportError(err);
      setError(e.message);
      setState('error');
      analyticsService.trackEvent('support_error', { action: 'load_tickets', code: e.code, entry_point: entryPoint });
    }
  }, [service, entryPoint]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  if (state === 'unavailable' && fallback) return <>{fallback}</>;

  const newButton = (
    <TouchableOpacity accessibilityRole="button" onPress={onNewConversation} style={s.newButton} testID="support-inbox-new">
      <MaterialIcons name="edit" size={18} color={theme.onPrimary} />
      <Text style={s.newButtonText}>New message</Text>
    </TouchableOpacity>
  );

  return (
    <View style={s.screen}>
      <SettingsScreenHeader icon="support-agent" title="Bounty support" onBack={onBack} />
      {state === 'loading' ? (
        <View style={s.list} testID="support-inbox-loading">
          <JobRecordsSkeleton count={3} label="Loading your conversations" />
        </View>
      ) : state === 'error' ? (
        <View style={s.center} testID="support-inbox-error">
          <MaterialIcons name="cloud-off" size={32} color={theme.textSecondary} />
          <Text style={s.emptyTitle}>{error}</Text>
          <TouchableOpacity accessibilityRole="button" style={s.retry} onPress={() => { setState('loading'); void load(); }}>
            <Text style={s.newButtonText}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <FlatList
          data={tickets}
          keyExtractor={(t) => t.id}
          contentContainerStyle={[s.list, { paddingBottom: insets.bottom + 96 }]}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.primary} />}
          ListEmptyComponent={
            <View style={s.empty} testID="support-inbox-empty">
              <MaterialIcons name="forum" size={36} color={theme.textSecondary} />
              <Text style={s.emptyTitle}>No conversations yet</Text>
              <Text style={s.emptyBody}>
                Stuck on a job, a payment or your account? Send us a message. A real person replies, usually within one
                business day.
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const unread = item.unread_count > 0;
            const preview = item.last_message ? splitContext(item.last_message).body.replace(/\s+/g, ' ').trim() : '';
            return (
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel={`${unread ? 'New reply. ' : ''}${STATUS_LABEL[item.status] ?? 'Open'}. ${preview}`}
                onPress={() => onOpenTicket(item.id)}
                style={s.row}
                testID="support-inbox-row"
              >
                <View style={[s.dot, unread ? s.dotOn : null]} />
                <View style={s.rowBody}>
                  <View style={s.rowTop}>
                    <Text style={[s.status, item.status === 'pending' && s.statusAttention]}>{STATUS_LABEL[item.status] ?? 'Open'}</Text>
                    <Text style={s.when}>{when(item.last_message_at ?? item.created_at)}</Text>
                  </View>
                  <Text style={[s.preview, unread && s.previewUnread]} numberOfLines={2}>
                    {preview || 'Conversation with the Bounty team'}
                  </Text>
                  {unread && <Text style={s.unread}>{item.unread_count === 1 ? '1 new reply' : `${item.unread_count} new replies`}</Text>}
                </View>
              </TouchableOpacity>
            );
          }}
        />
      )}
      {state === 'ready' && <View style={[s.footer, { paddingBottom: insets.bottom + 16 }]}>{newButton}</View>}
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.background },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
    list: { padding: 16, flexGrow: 1 },
    empty: { alignItems: 'center', paddingTop: 48, paddingHorizontal: 24 },
    emptyTitle: { color: t.text, fontSize: 17, fontWeight: '700', marginTop: 12, textAlign: 'center' },
    emptyBody: { color: t.textSecondary, fontSize: 15, lineHeight: 21, marginTop: 8, textAlign: 'center' },
    row: {
      flexDirection: 'row',
      backgroundColor: t.surface,
      borderRadius: 16,
      borderWidth: 1,
      ...t.insetBorder,
      padding: 14,
      marginBottom: 10,
    },
    dot: { width: 10, height: 10, borderRadius: 5, marginTop: 5, marginRight: 10, backgroundColor: 'transparent' },
    dotOn: { backgroundColor: t.primary },
    rowBody: { flex: 1 },
    rowTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 },
    status: { color: t.textSecondary, fontSize: 13, fontWeight: '600' },
    statusAttention: { color: t.warningText },
    when: { color: t.textSecondary, fontSize: 13 },
    preview: { color: t.textSecondary, fontSize: 15, lineHeight: 21 },
    previewUnread: { color: t.text, fontWeight: '600' },
    unread: { color: t.primaryLight, fontSize: 13, fontWeight: '700', marginTop: 4 },
    footer: { position: 'absolute', left: 16, right: 16, bottom: 0 },
    newButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: t.primary,
      borderRadius: 14,
      minHeight: 52,
    },
    newButtonText: { color: t.onPrimary, fontSize: 16, fontWeight: '700' },
    retry: { marginTop: 16, backgroundColor: t.primary, borderRadius: 12, paddingHorizontal: 20, paddingVertical: 12 },
  });
}
