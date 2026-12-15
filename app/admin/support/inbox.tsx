// app/admin/support/inbox.tsx — Support inbox (COM-03).
//
// Three tabs:
//  - Cases: support_cases (the website's "talk to a person", problem reports,
//    email replies, jobs the map can't place). Oldest first, with age. Take
//    a case, add an internal note, reply to the person (bell, push and email
//    through send_system_notification), resolve with a note. Every one of
//    those is written to the Audit Log with your name.
//  - Bug reports: feedback_reports. Read-only.
//  - Ideas: feature_requests. Read-only.
// External accounts by default; internal and deleted accounts are kept apart,
// never folded in. A failed read says "Couldn't check <source>", never 0.
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Linking, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { AdminHeader } from '../../../components/admin/AdminHeader';
import {
  AdminBadge,
  AdminEmpty,
  AdminError,
  AdminFilterChips,
  AdminLoading,
  AdminScreen,
  formatDateTime,
} from '../../../components/admin/AdminUI';
import { errorMessage, useAdminSheet } from '../../../components/admin/ConfirmSheet';
import { AdminPillButton, ReasonForm } from '../../../components/admin/ReasonForm';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AdminMetricClass } from '../../../lib/admin/adminOverviewClient';
import {
  CASE_STATUS_LABEL,
  caseKindLabel,
  feedbackStatusLabel,
  formatCaseAge,
  supportInboxClient,
  type SupportCase,
  type SupportCaseFilter,
  type SupportFeedbackItem,
  type SupportFeedbackSource,
  type SupportNote,
} from '../../../lib/admin/supportInboxClient';
import { ROUTES } from '../../../lib/routes';
import { supabase } from '../../../lib/supabase';

type Source = 'cases' | SupportFeedbackSource;
const SOURCES: readonly Source[] = ['cases', 'feedback', 'ideas'];
const SOURCE_NAME: Record<Source, string> = { cases: 'support cases', feedback: 'bug reports', ideas: 'ideas' };
const CLASSES: readonly AdminMetricClass[] = ['external', 'internal', 'unknown', 'all'];
const CLASS_LABEL: Record<AdminMetricClass, string> = {
  external: 'External',
  internal: 'Internal',
  unknown: 'Account deleted / none',
  all: 'Everyone',
};
const CASE_FILTERS: readonly SupportCaseFilter[] = ['open', 'resolved'];
const CHANNEL_LABEL: Record<string, string> = { web: 'Website', email: 'Email', system: 'Automatic' };
const NOTE_LABEL: Record<SupportNote['kind'], string> = {
  note: 'Internal note',
  reply: 'Reply sent',
  resolution: 'Resolved',
};

type Load<T> = { state: 'loading' } | { state: 'error'; error: string } | { state: 'ok'; data: T };

export default function AdminSupportInboxScreen() {
  const { theme } = useAppTheme();
  const router = useRouter();
  const sheet = useAdminSheet();
  const params = useLocalSearchParams<{ tab?: string }>();
  const [source, setSource] = useState<Source>(
    (SOURCES as readonly string[]).includes(String(params.tab)) ? (params.tab as Source) : 'cases'
  );
  const [cls, setCls] = useState<AdminMetricClass>('external');
  const [caseFilter, setCaseFilter] = useState<SupportCaseFilter>('open');
  const [cases, setCases] = useState<Load<Awaited<ReturnType<typeof supportInboxClient.listCases>>>>({ state: 'loading' });
  const [feedback, setFeedback] = useState<Load<Awaited<ReturnType<typeof supportInboxClient.listFeedback>>>>({
    state: 'loading',
  });
  const [refreshing, setRefreshing] = useState(false);
  const [me, setMe] = useState<string | null>(null);

  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => setMe(data.session?.user?.id ?? null));
  }, []);

  const load = useCallback(async () => {
    if (source === 'cases') {
      try {
        setCases({ state: 'ok', data: await supportInboxClient.listCases(caseFilter, cls) });
      } catch (e) {
        setCases({ state: 'error', error: errorMessage(e, 'admin_support_cases failed') });
      }
    } else {
      try {
        setFeedback({ state: 'ok', data: await supportInboxClient.listFeedback(source, cls) });
      } catch (e) {
        setFeedback({ state: 'error', error: errorMessage(e, 'admin_support_feedback failed') });
      }
    }
  }, [source, caseFilter, cls]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const switchSource = (next: Source) => {
    if (next === source) return;
    if (next === 'cases') setCases({ state: 'loading' });
    else setFeedback({ state: 'loading' });
    setSource(next);
  };

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  // Counts only from a successful read; otherwise just the name.
  const sourceLabel = (s: Source): string => {
    if (s === 'cases') {
      if (source === 'cases' && cases.state === 'ok') {
        const n = cases.data.counts.open + cases.data.counts.inProgress;
        return `Cases · ${n} open`;
      }
      return 'Cases';
    }
    const name = s === 'feedback' ? 'Bug reports' : 'Ideas';
    if (source === s && feedback.state === 'ok') return `${name} · ${feedback.data.counts.waiting} waiting`;
    return name;
  };

  const subtitle = useMemo(() => {
    if (source !== 'cases' || cases.state !== 'ok') return undefined;
    const c = cases.data.counts;
    const open = c.open + c.inProgress;
    if (open === 0) return 'Nothing open';
    const oldest = c.oldestOpenAt ? formatCaseAge((Date.now() - new Date(c.oldestOpenAt).getTime()) / 3_600_000) : null;
    return `${open} open${oldest ? ` · oldest ${oldest}` : ''}`;
  }, [source, cases]);

  const act = useCallback(
    async (work: () => Promise<void>, ok: { title: string; message?: string }, failTitle: string) => {
      try {
        await work();
        sheet.notify({ tone: 'success', ...ok });
        await load();
      } catch (e) {
        sheet.notify({ tone: 'error', title: failTitle, message: errorMessage(e, 'Nothing was changed.') });
        throw e;
      }
    },
    [load, sheet]
  );

  const current: Load<unknown> = source === 'cases' ? cases : feedback;

  return (
    <AdminScreen>
      <AdminHeader title="Support inbox" subtitle={subtitle} backFallback={ROUTES.ADMIN.USERS} />
      <View style={{ paddingHorizontal: theme.spacing.lg, gap: 8, paddingTop: 8 }}>
        <AdminFilterChips<Source> options={SOURCES} value={source} onChange={switchSource} labelFor={sourceLabel} />
        <AdminFilterChips<AdminMetricClass> options={CLASSES} value={cls} onChange={setCls} labelFor={(c) => CLASS_LABEL[c]} />
        {source === 'cases' ? (
          <AdminFilterChips<SupportCaseFilter>
            options={CASE_FILTERS}
            value={caseFilter}
            onChange={setCaseFilter}
            labelFor={(f) => (f === 'open' ? 'Open, oldest first' : 'Resolved, newest first')}
          />
        ) : null}
      </View>

      {current.state === 'loading' ? (
        <AdminLoading label={`Loading ${SOURCE_NAME[source]}…`} />
      ) : current.state === 'error' ? (
        <AdminError
          title={`Couldn't check ${SOURCE_NAME[source]}`}
          message="The list could not be read, so nothing is shown as zero. Try again; if it keeps failing the session may have expired."
          detail={current.error}
          onRetry={() => void load()}
        />
      ) : source === 'cases' && cases.state === 'ok' ? (
        <FlatList
          data={cases.data.items}
          keyExtractor={(c) => c.id}
          contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48, gap: theme.spacing.sm }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={theme.primary} />}
          renderItem={({ item }) => (
            <CaseCard
              item={item}
              me={me}
              onOpenJob={(id) => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(id) as never)}
              onOpenPerson={(id) => router.push(ROUTES.ADMIN.USER_DETAIL(id) as never)}
              onTake={() =>
                act(() => supportInboxClient.assign(item.id).then(() => undefined), { title: 'Case is yours' }, "Couldn't take the case").catch(
                  () => undefined
                )
              }
              onNote={(text) =>
                act(() => supportInboxClient.addNote(item.id, text), { title: 'Note saved' }, "Couldn't save the note")
              }
              onReply={(text) =>
                act(
                  async () => {
                    const r = await supportInboxClient.reply(item.id, text);
                    if (r.alreadySent) throw new Error('That reply was already sent a moment ago.');
                  },
                  { title: 'Reply sent', message: 'They get it in the app (bell and push) and by email.' },
                  "Couldn't send the reply"
                )
              }
              onResolve={(text) =>
                act(() => supportInboxClient.resolve(item.id, text).then(() => undefined), { title: 'Case resolved' }, "Couldn't resolve the case")
              }
            />
          )}
          ListEmptyComponent={
            <AdminEmpty
              icon="support-agent"
              title={caseFilter === 'open' ? 'No open support cases' : 'No resolved cases yet'}
              description={`Checked support cases for ${CLASS_LABEL[cls].toLowerCase()} accounts.`}
            />
          }
        />
      ) : feedback.state === 'ok' ? (
        <FlatList
          data={feedback.data.items}
          keyExtractor={(f) => f.id}
          contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48, gap: theme.spacing.sm }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={theme.primary} />}
          renderItem={({ item }) => (
            <FeedbackCard item={item} onOpenPerson={(id) => router.push(ROUTES.ADMIN.USER_DETAIL(id) as never)} />
          )}
          ListEmptyComponent={
            <AdminEmpty
              icon="feedback"
              title={source === 'feedback' ? 'No bug reports' : 'No ideas'}
              description={`Checked ${SOURCE_NAME[source]} from ${CLASS_LABEL[cls].toLowerCase()} accounts.`}
            />
          }
        />
      ) : null}
    </AdminScreen>
  );
}

/* ─────────────────────────── Case card ─────────────────────────── */

type Composer = null | 'note' | 'reply' | 'resolve';

function CaseCard({
  item,
  me,
  onOpenJob,
  onOpenPerson,
  onTake,
  onNote,
  onReply,
  onResolve,
}: {
  item: SupportCase;
  me: string | null;
  onOpenJob: (id: string) => void;
  onOpenPerson: (id: string) => void;
  onTake: () => void;
  onNote: (text: string) => Promise<void>;
  onReply: (text: string) => Promise<void>;
  onResolve: (text: string) => Promise<void>;
}) {
  const { theme } = useAppTheme();
  const [composer, setComposer] = useState<Composer>(null);
  const [history, setHistory] = useState<Load<SupportNote[]> | null>(null);
  const muted = { fontSize: 12, color: theme.textSecondary } as const;
  const open = item.status !== 'resolved';
  const stale = open && (item.ageHours ?? 0) >= 48;

  const loadHistory = useCallback(async () => {
    setHistory({ state: 'loading' });
    try {
      setHistory({ state: 'ok', data: (await supportInboxClient.caseHistory(item.id)).notes });
    } catch (e) {
      setHistory({ state: 'error', error: errorMessage(e, 'admin_support_case_notes failed') });
    }
  }, [item.id]);

  const wrap = (fn: (text: string) => Promise<void>) => async (text: string) => {
    await fn(text);
    setComposer(null);
    if (history) void loadHistory();
  };

  const details = Object.entries(item.metadata).filter(
    ([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
  );

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: theme.border,
          borderLeftColor: !open ? theme.success : stale ? theme.error : theme.warning,
          borderRadius: theme.radius.lg,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text, flex: 1 }} accessibilityHint={item.kind}>
          {caseKindLabel(item.kind)}
        </Text>
        <Text style={{ fontSize: 13, fontWeight: '700', color: stale ? theme.error : theme.textSecondary }}>
          {formatCaseAge(item.ageHours)}
        </Text>
      </View>
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        <AdminBadge label={CASE_STATUS_LABEL[item.status]} tone={open ? (item.status === 'open' ? 'warning' : 'info') : 'success'} />
        {item.cls !== 'external' ? (
          <AdminBadge label={item.cls === 'unknown' ? 'No account' : 'Internal'} tone="neutral" />
        ) : null}
        <Text style={muted}>{CHANNEL_LABEL[item.channel] ?? item.channel}</Text>
      </View>
      {item.summary ? <Text style={{ fontSize: 14, color: theme.text, lineHeight: 20 }}>{item.summary}</Text> : null}
      <Text style={muted}>
        {item.posterName ? `@${item.posterName}` : item.posterId ? 'Deleted account' : 'No account on file'}
        {item.bountyTitle ? ` · “${item.bountyTitle}”` : item.bountyId ? ' · job deleted' : ''}
        {' · opened '}
        {formatDateTime(item.createdAt)}
      </Text>
      <Text style={muted}>
        {item.assignedTo
          ? `Handled by ${item.assignedTo === me ? 'you' : item.assignedName ? `@${item.assignedName}` : 'another admin'}`
          : open
            ? 'Nobody has taken it yet'
            : ''}
        {item.resolvedAt
          ? `${item.assignedTo ? ' · ' : ''}Resolved by ${item.resolvedByName ? `@${item.resolvedByName}` : 'an admin'} ${formatDateTime(item.resolvedAt)}`
          : ''}
      </Text>

      {composer === 'note' ? (
        <ReasonForm
          prompt="Internal note (only admins see it)"
          placeholder="What you found or did"
          submitLabel="Save note"
          icon="sticky-note-2"
          maxLength={2000}
          multiline
          onSubmit={wrap(onNote)}
          onCancel={() => setComposer(null)}
        />
      ) : composer === 'reply' ? (
        <ReasonForm
          prompt={`Reply to ${item.posterName ? `@${item.posterName}` : 'them'}: sent to their bell, phone and email`}
          placeholder="Write what they will read"
          submitLabel="Send reply"
          busyLabel="Sending…"
          icon="send"
          maxLength={2000}
          multiline
          onSubmit={wrap(onReply)}
          onCancel={() => setComposer(null)}
        />
      ) : composer === 'resolve' ? (
        <ReasonForm
          prompt="How was it resolved?"
          placeholder="e.g. Fixed the address and told the poster"
          submitLabel="Resolve case"
          busyLabel="Resolving…"
          icon="check-circle"
          tone="success"
          maxLength={1000}
          onSubmit={wrap(onResolve)}
          onCancel={() => setComposer(null)}
        />
      ) : (
        <View style={[styles.row, { flexWrap: 'wrap', marginTop: 4 }]}>
          {open && item.assignedTo !== me ? <AdminPillButton icon="pan-tool" label="Take it" onPress={onTake} /> : null}
          {open ? <AdminPillButton icon="sticky-note-2" label="Add note" onPress={() => setComposer('note')} /> : null}
          {open ? (
            <AdminPillButton icon="send" label="Reply" onPress={() => setComposer('reply')} disabled={!item.canReply} />
          ) : null}
          {open ? <AdminPillButton icon="check-circle" label="Resolve" tone="success" onPress={() => setComposer('resolve')} /> : null}
          {item.bountyId && item.bountyTitle ? (
            <AdminPillButton icon="work-outline" label="Open job" onPress={() => onOpenJob(item.bountyId as string)} />
          ) : null}
          {item.posterId && item.posterName ? (
            <AdminPillButton icon="person-outline" label="Open person" onPress={() => onOpenPerson(item.posterId as string)} />
          ) : null}
          <AdminPillButton
            icon={history ? 'expand-less' : 'history'}
            label={history ? 'Hide history' : `History${item.noteCount ? ` (${item.noteCount})` : ''}`}
            onPress={() => (history ? setHistory(null) : void loadHistory())}
          />
        </View>
      )}
      {open && !item.canReply && composer === null ? (
        <Text style={[muted, { fontStyle: 'italic' }]}>
          No account to reply to in the app. Answer by email, then add a note saying so.
        </Text>
      ) : null}

      {history ? (
        <View style={{ marginTop: 6, gap: 6, borderTopWidth: 1, borderTopColor: theme.border, paddingTop: 8 }}>
          {details.length > 0 ? (
            <View style={{ gap: 2 }}>
              {details.map(([k, v]) => (
                <Text key={k} style={muted} selectable>
                  {k.replace(/_/g, ' ')}: {String(v)}
                </Text>
              ))}
            </View>
          ) : null}
          {history.state === 'loading' ? (
            <Text style={muted}>Loading history…</Text>
          ) : history.state === 'error' ? (
            <Text style={[muted, { color: theme.warning }]}>Couldn&apos;t check the case history: {history.error}</Text>
          ) : history.data.length === 0 ? (
            <Text style={muted}>No notes yet. Nothing has been written on this case in the console.</Text>
          ) : (
            history.data.map((n) => (
              <View key={n.id} style={{ gap: 2 }}>
                <Text style={{ fontSize: 12, fontWeight: '600', color: n.kind === 'reply' ? theme.primary : theme.textSecondary }}>
                  {NOTE_LABEL[n.kind]} · {n.adminName ? `@${n.adminName}` : 'an admin'} · {formatDateTime(n.createdAt)}
                </Text>
                <Text style={{ fontSize: 13, color: theme.text }} selectable>
                  {n.body}
                </Text>
              </View>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

/* ─────────────────────────── Feedback card ─────────────────────────── */

function FeedbackCard({ item, onOpenPerson }: { item: SupportFeedbackItem; onOpenPerson: (id: string) => void }) {
  const { theme } = useAppTheme();
  const muted = { fontSize: 12, color: theme.textSecondary } as const;
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: theme.border,
          borderLeftColor: item.waiting ? theme.warning : theme.border,
          borderRadius: theme.radius.lg,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: theme.text, flex: 1 }}>{item.title}</Text>
        <Text style={{ fontSize: 13, fontWeight: '700', color: theme.textSecondary }}>{formatCaseAge(item.ageHours)}</Text>
      </View>
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        <AdminBadge label={feedbackStatusLabel(item.status)} tone={item.waiting ? 'warning' : 'neutral'} />
        {item.cls !== 'external' ? <AdminBadge label={item.cls === 'unknown' ? 'No account' : 'Internal'} tone="neutral" /> : null}
      </View>
      <Text style={{ fontSize: 14, color: theme.text, lineHeight: 20 }} selectable>
        {item.description}
      </Text>
      <Text style={muted}>
        {item.userName ? `@${item.userName}` : 'No account on file'}
        {item.platform ? ` · ${item.platform}` : ''}
        {item.appVersion ? ` · app ${item.appVersion}` : ''}
        {' · '}
        {formatDateTime(item.createdAt)}
      </Text>
      <View style={[styles.row, { flexWrap: 'wrap', marginTop: 4 }]}>
        {item.userId && item.userName ? (
          <AdminPillButton icon="person-outline" label="Open person" onPress={() => onOpenPerson(item.userId as string)} />
        ) : null}
        {item.screenshotUrl ? (
          <AdminPillButton
            icon="image"
            label="Screenshot"
            onPress={() => void Linking.openURL(item.screenshotUrl as string)}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderLeftWidth: 4, padding: 14, gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
});
