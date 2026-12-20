/**
 * One conversation with the Bounty team (PostHog Support), or a new one.
 *
 * - New (ticketId null): checks the chat is available, then shows an intro and
 *   a composer. When the chat is unavailable it renders `fallback` instead
 *   (the email form), so the person always has a way to reach us.
 * - Existing: loads the messages, polls for replies every 15s while the app is
 *   in the foreground, and marks the team's replies read.
 *
 * Sending is optimistic: the message shows at once as "Sending…", and if the
 * network drops it stays on screen as "Not sent · Tap to retry" with its text
 * intact. The person never loses what they wrote and never has to leave the
 * job they were on: this screen is pushed on top, and Back returns there.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { SettingsScreenHeader } from 'components/ui/settings-screen-header';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { analyticsService } from '../../lib/services/analytics-service';
import {
  isTeamMessage,
  SUPPORT_MESSAGE_MAX_LENGTH,
  supportService,
  toSupportError,
  type SupportEntryPoint,
  type SupportMessage,
  type SupportService,
} from '../../lib/services/support-service';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { KeyboardAvoidingScreen } from '../ui/keyboard-avoiding';
import { InlineLoader } from '../ui/loading';
import { ChatMessagesListSkeleton } from '../ui/skeleton-loaders';

const POLL_MS = 15_000;
const CONTEXT_DIVIDER = '\n\n---\n';

type Pending = { localId: string; content: string; state: 'sending' | 'failed'; created_at: string; error?: string };
type Row = { kind: 'message'; message: SupportMessage } | { kind: 'pending'; pending: Pending };

export interface SupportThreadProps {
  ticketId: string | null;
  entryPoint: SupportEntryPoint;
  bountyId?: string | null;
  bountyTitle?: string | null;
  onBack: () => void;
  /** Shown instead of the chat when it is unavailable and this is a new conversation. */
  fallback?: React.ReactNode;
  /** Injected in tests. */
  service?: SupportService;
  /** Injected in tests: 0 turns polling off. */
  pollMs?: number;
}

/** "Job: …" footer lines the server appends to a first message, shown smaller than the message. */
export function splitContext(content: string): { body: string; context: string | null } {
  const i = content.lastIndexOf(CONTEXT_DIVIDER);
  if (i === -1) return { body: content, context: null };
  return { body: content.slice(0, i), context: content.slice(i + CONTEXT_DIVIDER.length).trim() || null };
}

function timeLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function mergeMessages(current: SupportMessage[], incoming: SupportMessage[]): SupportMessage[] {
  if (incoming.length === 0) return current;
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return Array.from(byId.values()).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

export function SupportThread({
  ticketId: initialTicketId,
  entryPoint,
  bountyId,
  bountyTitle,
  onBack,
  fallback,
  service = supportService,
  pollMs = POLL_MS,
}: SupportThreadProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();

  const [ticketId, setTicketId] = useState<string | null>(initialTicketId);
  const [availability, setAvailability] = useState<'checking' | 'available' | 'unavailable'>(
    initialTicketId ? 'available' : 'checking'
  );
  const [mode, setMode] = useState<'identity' | 'guest' | undefined>(undefined);
  const [messages, setMessages] = useState<SupportMessage[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [loading, setLoading] = useState<boolean>(Boolean(initialTicketId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestName, setGuestName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [justSent, setJustSent] = useState(false);
  const listRef = useRef<FlatList<Row>>(null);
  const mounted = useRef(true);
  const sendingRef = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const trackError = useCallback(
    (action: string, code: string) => {
      analyticsService.trackEvent('support_error', { action, code, entry_point: entryPoint, bounty_id: bountyId ?? null });
    },
    [entryPoint, bountyId]
  );

  // ── availability (new conversations) ─────────────────────────────────
  useEffect(() => {
    if (initialTicketId) return;
    let alive = true;
    service.status().then((st) => {
      if (!alive) return;
      setMode(st.mode);
      setAvailability(st.available ? 'available' : 'unavailable');
      analyticsService.trackEvent('support_opened', {
        entry_point: entryPoint,
        bounty_id: bountyId ?? null,
        surface: 'new_conversation',
        available: st.available,
        mode: st.mode ?? null,
      });
    });
    return () => {
      alive = false;
    };
  }, [initialTicketId, service, entryPoint, bountyId]);

  // ── load + poll (existing conversations) ─────────────────────────────
  const lastCreatedAt = messages.length ? messages[messages.length - 1].created_at : null;
  const lastCreatedAtRef = useRef<string | null>(null);
  lastCreatedAtRef.current = lastCreatedAt;

  const markRead = useCallback(
    async (id: string) => {
      try {
        await service.markRead(id);
        analyticsService.trackEvent('support_ticket_marked_read', { ticket_id: id, entry_point: entryPoint });
      } catch (err) {
        trackError('mark_read', toSupportError(err).code);
      }
    },
    [service, entryPoint, trackError]
  );

  const load = useCallback(
    async (id: string, opts: { initial: boolean; trackView?: boolean }) => {
      try {
        const after = opts.initial ? null : lastCreatedAtRef.current;
        const r = await service.messages(id, after);
        if (!mounted.current) return;
        setMessages((cur) => (opts.initial ? mergeMessages([], r.messages) : mergeMessages(cur, r.messages)));
        setStatus(r.status);
        setLoadError(null);
        if (opts.initial && opts.trackView !== false) {
          analyticsService.trackEvent('support_ticket_viewed', {
            ticket_id: id,
            entry_point: entryPoint,
            unread_count: r.unreadCount,
            status: r.status,
          });
        }
        if (r.unreadCount > 0 && r.messages.some(isTeamMessage)) {
          void markRead(id);
        }
      } catch (err) {
        if (!mounted.current) return;
        const e = toSupportError(err);
        // A failed background poll keeps what is on screen; only a failed
        // first load replaces it with an error.
        if (opts.initial) setLoadError(e.message);
        trackError(opts.initial ? 'load_messages' : 'poll_messages', e.code);
      } finally {
        if (mounted.current && opts.initial) setLoading(false);
      }
    },
    [service, entryPoint, markRead, trackError]
  );

  useEffect(() => {
    if (!initialTicketId) return;
    setLoading(true);
    void load(initialTicketId, { initial: true });
  }, [initialTicketId, load]);

  useEffect(() => {
    if (!ticketId || !pollMs) return;
    let appActive = AppState.currentState === 'active' || AppState.currentState == null;
    const sub = AppState.addEventListener?.('change', (next) => {
      const wasActive = appActive;
      appActive = next === 'active';
      // Coming back to the app: check for a reply straight away.
      if (appActive && !wasActive) void load(ticketId, { initial: false });
    });
    const timer = setInterval(() => {
      if (appActive) void load(ticketId, { initial: false });
    }, pollMs);
    return () => {
      clearInterval(timer);
      sub?.remove?.();
    };
  }, [ticketId, pollMs, load]);

  // ── send ─────────────────────────────────────────────────────────────
  const deliver = useCallback(
    async (p: Pending) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setPending((cur) => cur.map((x) => (x.localId === p.localId ? { ...x, state: 'sending', error: undefined } : x)));
      const isNew = !ticketId;
      try {
        const r = await service.send({
          message: p.content,
          ticketId,
          entryPoint,
          bountyId: bountyId ?? null,
          guestEmail: mode === 'guest' && isNew ? guestEmail : null,
          guestName: mode === 'guest' && isNew ? guestName : null,
        });
        if (!mounted.current) return;
        // Show the message as the server stored it (a first message carries
        // the job line), then drop the optimistic copy.
        setPending((cur) => cur.filter((x) => x.localId !== p.localId));
        if (isNew) {
          setTicketId(r.ticket_id);
          setJustSent(true);
          analyticsService.trackEvent('support_ticket_created', {
            ticket_id: r.ticket_id,
            entry_point: entryPoint,
            bounty_id: bountyId ?? null,
            mode: mode ?? null,
          });
        } else {
          analyticsService.trackEvent('support_message_sent', { ticket_id: r.ticket_id, entry_point: entryPoint, mode: mode ?? null });
        }
        // Opening a conversation counts as a view; sending in one does not.
        await load(r.ticket_id, { initial: isNew, trackView: false });
      } catch (err) {
        const e = toSupportError(err);
        if (!mounted.current) return;
        if (e.code === 'email_required') setFormError(e.message);
        setPending((cur) => cur.map((x) => (x.localId === p.localId ? { ...x, state: 'failed', error: e.message } : x)));
        trackError(isNew ? 'create_ticket' : 'send_message', e.code);
      } finally {
        sendingRef.current = false;
      }
    },
    [ticketId, service, entryPoint, bountyId, mode, guestEmail, guestName, load, trackError]
  );

  const onSend = useCallback(() => {
    const text = draft.trim();
    if (!text || sendingRef.current) return;
    if (mode === 'guest' && !ticketId && !/^\S+@\S+\.\S+$/.test(guestEmail.trim())) {
      setFormError('Please add your email so we can reply.');
      return;
    }
    setFormError(null);
    const p: Pending = { localId: `local-${Date.now()}`, content: text, state: 'sending', created_at: new Date().toISOString() };
    setPending((cur) => [...cur, p]);
    setDraft('');
    void deliver(p);
  }, [draft, mode, ticketId, guestEmail, deliver]);

  const rows: Row[] = useMemo(
    () => [
      ...messages.map((m) => ({ kind: 'message' as const, message: m })),
      ...pending.map((p) => ({ kind: 'pending' as const, pending: p })),
    ],
    [messages, pending]
  );

  // Keep the newest message in view; after layout, so the list knows its height.
  useEffect(() => {
    if (!rows.length) return;
    const t = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
    return () => clearTimeout(t);
  }, [rows.length]);

  // ── render ───────────────────────────────────────────────────────────
  if (availability === 'checking') {
    return (
      <View style={s.screen}>
        <SettingsScreenHeader icon="support-agent" title="Bounty support" onBack={onBack} />
        <View style={s.center} testID="support-thread-checking">
          <InlineLoader />
        </View>
      </View>
    );
  }
  if (availability === 'unavailable' && !ticketId && fallback) return <>{fallback}</>;

  const sendingNow = pending.some((p) => p.state === 'sending');
  const canSend = draft.trim().length > 0 && !sendingNow;
  const isNewConversation = !ticketId;
  const showGuestFields = mode === 'guest' && isNewConversation;

  const renderRow = ({ item }: { item: Row }) => {
    if (item.kind === 'pending') {
      const p = item.pending;
      const failed = p.state === 'failed';
      return (
        <TouchableOpacity
          accessibilityRole={failed ? 'button' : undefined}
          accessibilityLabel={failed ? 'Message not sent. Tap to retry.' : undefined}
          disabled={!failed}
          onPress={() => void deliver(p)}
          style={[s.bubble, s.mine, failed && s.failed]}
          testID={failed ? 'support-message-failed' : 'support-message-sending'}
        >
          <Text style={s.mineText}>{p.content}</Text>
          <Text style={[s.meta, s.mineMeta]}>{failed ? `Not sent · Tap to retry${p.error ? `\n${p.error}` : ''}` : 'Sending…'}</Text>
        </TouchableOpacity>
      );
    }
    const m = item.message;
    const team = isTeamMessage(m);
    const { body, context } = splitContext(m.content);
    return (
      <View style={[s.bubble, team ? s.theirs : s.mine]} testID={team ? 'support-message-team' : 'support-message-mine'}>
        {team && <Text style={s.author}>{m.author_name?.trim() || 'Bounty team'}</Text>}
        <Text style={team ? s.theirsText : s.mineText} selectable>
          {body}
        </Text>
        {context && <Text style={[s.contextText, team ? null : s.mineMeta]}>{context}</Text>}
        <Text style={[s.meta, team ? null : s.mineMeta]}>{timeLabel(m.created_at)}</Text>
      </View>
    );
  };

  const intro = (
    <View style={s.intro} testID="support-thread-intro">
      <Text style={s.introTitle}>Message the Bounty team</Text>
      <Text style={s.introBody}>
        Ask about a job, a payment or your account. A real person replies, usually within one business day, and we’ll
        let you know when they do.
      </Text>
      {!!bountyTitle && <Text style={s.introJob}>About your job: {bountyTitle}</Text>}
      <Text style={s.introHint}>To message your helper or poster, use the job’s chat instead.</Text>
      <Text style={s.introHint}>Never send card numbers, bank details or passwords. We will never ask for them.</Text>
    </View>
  );

  return (
    <KeyboardAvoidingScreen style={s.screen} offset={insets.bottom}>
      <SettingsScreenHeader icon="support-agent" title="Bounty support" onBack={onBack} />
      {loading ? (
        <View style={{ flex: 1 }} testID="support-thread-loading">
          <ChatMessagesListSkeleton count={4} />
        </View>
      ) : loadError && messages.length === 0 ? (
        <View style={s.center} testID="support-thread-error">
          <MaterialIcons name="cloud-off" size={32} color={theme.textSecondary} />
          <Text style={s.errorText}>{loadError}</Text>
          <TouchableOpacity
            accessibilityRole="button"
            style={s.retry}
            onPress={() => {
              if (!ticketId) return;
              setLoading(true);
              void load(ticketId, { initial: true });
            }}
          >
            <Text style={s.retryText}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={rows}
          keyExtractor={(r) => (r.kind === 'message' ? r.message.id : r.pending.localId)}
          renderItem={renderRow}
          contentContainerStyle={s.list}
          ListHeaderComponent={isNewConversation && rows.length === 0 ? intro : null}
          ListFooterComponent={
            <>
              {justSent && (
                <Text style={s.note} testID="support-thread-sent-note">
                  Sent. We usually reply within one business day. We’ll notify you, and the reply will be here.
                </Text>
              )}
              {status === 'resolved' && !justSent && (
                <Text style={s.note}>This conversation is marked resolved. Send a message if you still need help.</Text>
              )}
            </>
          }
          keyboardShouldPersistTaps="handled"
        />
      )}

      <View style={[s.composer, { paddingBottom: insets.bottom + 8 }]}>
        {showGuestFields && (
          <View style={s.guestFields}>
            <TextInput
              value={guestEmail}
              onChangeText={setGuestEmail}
              placeholder="Your email (so we can reply)"
              placeholderTextColor={theme.textDisabled}
              keyboardType="email-address"
              autoCapitalize="none"
              autoComplete="email"
              style={s.field}
              accessibilityLabel="Your email"
              testID="support-guest-email"
            />
            <TextInput
              value={guestName}
              onChangeText={setGuestName}
              placeholder="Your name (optional)"
              placeholderTextColor={theme.textDisabled}
              style={s.field}
              accessibilityLabel="Your name"
            />
          </View>
        )}
        {!!formError && <Text style={s.formError}>{formError}</Text>}
        <View style={s.inputRow}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={isNewConversation ? 'How can we help?' : 'Write a reply'}
            placeholderTextColor={theme.textDisabled}
            multiline
            maxLength={SUPPORT_MESSAGE_MAX_LENGTH}
            style={s.input}
            accessibilityLabel="Message to Bounty support"
            testID="support-composer-input"
          />
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Send message"
            accessibilityState={{ disabled: !canSend }}
            disabled={!canSend}
            onPress={onSend}
            style={[s.send, !canSend && s.sendDisabled]}
            testID="support-composer-send"
          >
            {sendingNow ? (
              <ActivityIndicator size="small" color={theme.onPrimary} />
            ) : (
              <MaterialIcons name="send" size={20} color={theme.onPrimary} />
            )}
          </TouchableOpacity>
        </View>
      </View>
    </KeyboardAvoidingScreen>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.background },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
    list: { padding: 16, paddingBottom: 8, flexGrow: 1 },
    intro: {
      backgroundColor: t.surface,
      borderRadius: 16,
      borderWidth: 1,
      ...t.insetBorder,
      padding: 16,
      marginBottom: 16,
    },
    introTitle: { color: t.text, fontSize: 17, fontWeight: '700', marginBottom: 6 },
    introBody: { color: t.textSecondary, fontSize: 15, lineHeight: 21 },
    introJob: { color: t.text, fontSize: 15, fontWeight: '600', marginTop: 12 },
    introHint: { color: t.textSecondary, fontSize: 13, lineHeight: 18, marginTop: 12 },
    bubble: { maxWidth: '85%', borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10, marginBottom: 10 },
    mine: { alignSelf: 'flex-end', backgroundColor: t.primary, borderBottomRightRadius: 4 },
    theirs: {
      alignSelf: 'flex-start',
      backgroundColor: t.surface,
      borderWidth: 1,
      ...t.insetBorder,
      borderBottomLeftRadius: 4,
    },
    failed: { backgroundColor: t.error },
    author: { color: t.primaryLight, fontSize: 13, fontWeight: '700', marginBottom: 2 },
    mineText: { color: t.onPrimary, fontSize: 16, lineHeight: 22 },
    theirsText: { color: t.text, fontSize: 16, lineHeight: 22 },
    contextText: { color: t.textSecondary, fontSize: 12, lineHeight: 16, marginTop: 8 },
    meta: { color: t.textSecondary, fontSize: 12, marginTop: 4 },
    mineMeta: { color: t.onPrimary, opacity: 0.85 },
    note: { color: t.textSecondary, fontSize: 14, lineHeight: 20, textAlign: 'center', marginTop: 4, paddingHorizontal: 12 },
    errorText: { color: t.text, fontSize: 16, textAlign: 'center', marginTop: 12 },
    retry: { marginTop: 16, backgroundColor: t.primary, borderRadius: 12, paddingHorizontal: 20, paddingVertical: 12 },
    retryText: { color: t.onPrimary, fontSize: 16, fontWeight: '600' },
    composer: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: t.border,
      backgroundColor: t.background,
      paddingHorizontal: 12,
      paddingTop: 8,
    },
    guestFields: { gap: 8, marginBottom: 8 },
    field: {
      backgroundColor: t.surfaceSecondary,
      color: t.text,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 16,
    },
    formError: { color: t.errorText, fontSize: 14, marginBottom: 6 },
    inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
    input: {
      flex: 1,
      minHeight: 44,
      maxHeight: 140,
      backgroundColor: t.surfaceSecondary,
      color: t.text,
      borderRadius: 20,
      paddingHorizontal: 14,
      paddingTop: 11,
      paddingBottom: 11,
      fontSize: 16,
    },
    send: { width: 44, height: 44, borderRadius: 22, backgroundColor: t.primary, alignItems: 'center', justifyContent: 'center' },
    sendDisabled: { opacity: 0.45 },
  });
}
