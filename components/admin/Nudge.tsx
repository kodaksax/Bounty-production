// components/admin/Nudge.tsx — the nudge flow and its small UI pieces (OPS-03).
//
//   useNudgeFlow()      tap "Nudge poster" → read what fits the job now →
//                       pick a reminder if more than one fits → preview the
//                       exact title and message in the confirm sheet → send.
//   useNudgeHistory()   latest nudge per job and person for a list of jobs.
//   NudgeButton         the pill used on Today rows, Review actions and the
//                       case file header.
//   LastNudgeLine       "Nudged the poster 3h ago · Waiting to send".
//
// Replaces the old Message-poster action, which opened the operator's
// personal chat with no template and no log. Nothing here moves money.
import { MaterialIcons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  canNudgeAgain,
  historyKey,
  lastNudgeText,
  nextNudgeText,
  nudgeClient,
  nudgeErrorText,
  outcomeText,
  pickTemplate,
  templateLabel,
  type NudgeOption,
  type NudgeRecord,
  type NudgeRole,
} from '../../lib/admin/nudgeClient';
import { formatDateTime } from './AdminUI';
import { useAdminSheet, type SheetTargetRow } from './ConfirmSheet';

export interface NudgeRequest {
  bountyId: string;
  userId: string;
  role: NudgeRole;
  /** The reminder that matches where the nudge came from, if any. */
  preferred?: string | null;
  /** Logged with the nudge: where it was sent from and why. */
  note?: string;
}

/** Runs the whole nudge. Resolves true when a nudge was sent. */
export function useNudgeFlow(): (req: NudgeRequest) => Promise<boolean> {
  const sheet = useAdminSheet();
  const busy = useRef(false);

  return useCallback(
    async (req: NudgeRequest) => {
      if (busy.current) return false;
      busy.current = true;
      try {
        let options;
        try {
          options = await nudgeClient.fetchOptions(req.bountyId);
        } catch (e) {
          sheet.notify({ tone: 'error', title: "Couldn't check this job", message: nudgeErrorText(e).message });
          return false;
        }
        if (!options.exists) {
          sheet.notify({ tone: 'warning', title: 'This job no longer exists' });
          return false;
        }

        const who = req.role === 'helper' ? 'helper' : 'poster';
        const person = options.people.find((p) => p.userId === req.userId);
        const name = person?.username ? `@${person.username}` : `the ${who}`;
        const last = options.recent.find((r) => r.userId === req.userId) ?? null;

        if (!canNudgeAgain(last)) {
          sheet.notify({
            tone: 'warning',
            title: 'Already nudged today',
            message: `${lastNudgeText(last!)}. One nudge per person per job every 24 hours; the next can go after ${formatDateTime(last!.nextAllowedAt)}.`,
          });
          return false;
        }

        const { fitting, chosen: auto } = pickTemplate(options.options, req.userId, req.preferred ?? null);
        if (fitting.length === 0) {
          const mine = options.options.filter((o) => o.userId === req.userId);
          const why =
            mine.find((o) => o.template === req.preferred)?.refusal ??
            mine.find((o) => o.refusal)?.refusal ??
            `Nothing on this job is waiting on the ${who}.`;
          sheet.notify({ tone: 'info', title: `No reminder fits the ${who} right now`, message: why });
          return false;
        }

        let chosen: NudgeOption | null = auto;
        if (!chosen) {
          const picked = await sheet.choose<string>({
            title: `Which reminder for ${name}?`,
            body: 'Only reminders that fit the job right now are listed.',
            target: [{ label: 'Job', value: options.title ?? 'Untitled job' }],
            options: fitting.map((o) => ({ value: o.template, label: templateLabel(o.template), description: o.title ?? undefined })),
          });
          if (picked == null) return false;
          chosen = fitting.find((o) => o.template === picked) ?? null;
          if (!chosen) return false;
        }

        const target: SheetTargetRow[] = [
          { label: 'To', value: `${name} (${who})` },
          { label: 'Job', value: options.title ?? 'Untitled job' },
          { label: 'Title', value: chosen.title ?? '' },
          { label: 'Message', value: chosen.body ?? '' },
          { label: 'Opens', value: chosen.opens ?? 'The job' },
        ];
        if (last) {
          target.push({ label: 'Last nudge', value: `${lastNudgeText(last)} · ${outcomeText(last.outcome).label}` });
        }
        const ok = await sheet.confirm({
          title: `Nudge the ${who}?`,
          body: 'They get this in the app, and by push and email if their settings allow it. One nudge per person per job every 24 hours.',
          target,
          confirmLabel: 'Send nudge',
        });
        if (!ok) return false;

        try {
          const sent = await nudgeClient.send(req.bountyId, req.userId, chosen.template, req.note);
          sheet.notify({
            tone: sent.outboxId ? 'success' : 'warning',
            title: sent.outboxId ? 'Nudge sent' : 'Nudge in the app only',
            message: sent.outboxId
              ? `${name} gets “${sent.title}”. The next nudge can go after ${formatDateTime(sent.nextAllowedAt)}.`
              : `${name} will see “${sent.title}” in the app, but push and email were not queued.`,
          });
          return true;
        } catch (e) {
          const { title, message } = nudgeErrorText(e);
          sheet.notify({ tone: 'error', title, message });
          return false;
        }
      } finally {
        busy.current = false;
      }
    },
    [sheet]
  );
}

export interface NudgeHistoryState {
  /** Keyed by historyKey(bountyId, userId). */
  records: Map<string, NudgeRecord>;
  /** The read failed: rows say "couldn't check", not "not nudged". */
  failed: boolean;
  loaded: boolean;
  refetch: () => Promise<void>;
}

/** Latest nudge per job and person for the jobs on screen. */
export function useNudgeHistory(bountyIds: string[], version?: unknown): NudgeHistoryState {
  const key = useMemo(() => [...new Set(bountyIds)].sort().join(','), [bountyIds]);
  const [records, setRecords] = useState<Map<string, NudgeRecord>>(new Map());
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const seq = useRef(0);

  const refetch = useCallback(async () => {
    const ids = key ? key.split(',') : [];
    const mine = ++seq.current;
    if (ids.length === 0) {
      setRecords(new Map());
      setFailed(false);
      setLoaded(true);
      return;
    }
    try {
      const rows = await nudgeClient.history(ids);
      if (mine !== seq.current) return;
      setRecords(new Map(rows.map((r) => [historyKey(r.bountyId, r.userId), r])));
      setFailed(false);
    } catch {
      if (mine !== seq.current) return;
      setFailed(true);
    } finally {
      if (mine === seq.current) setLoaded(true);
    }
  }, [key]);

  // `version` is the inbox read the rows came from: a new one re-reads history.
  useEffect(() => {
    void refetch();
  }, [refetch, version]);

  return { records, failed, loaded, refetch };
}

export function NudgeButton({
  role,
  onPress,
  last,
  disabled,
}: {
  role: NudgeRole;
  onPress: () => void;
  last?: NudgeRecord | null;
  disabled?: boolean;
}) {
  const { theme } = useAppTheme();
  const wait = last ? nextNudgeText(last) : null;
  const label = wait ?? `Nudge ${role}`;
  const off = disabled || wait != null;
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={wait ? `Nudge ${role}: ${wait}` : `Nudge ${role}`}
      accessibilityState={{ disabled: off }}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={[styles.pill, { borderColor: theme.border, opacity: off ? 0.5 : 1 }]}
    >
      <MaterialIcons name="notifications-active" size={16} color={theme.primary} />
      <Text style={{ fontSize: 13, color: theme.text }}>{label}</Text>
    </TouchableOpacity>
  );
}

/** "Nudged the poster 3h ago · Sent · seen in the app" */
export function LastNudgeLine({ record, now }: { record: NudgeRecord; now?: Date }) {
  const { theme } = useAppTheme();
  const { label, tone } = outcomeText(record.outcome);
  const color =
    tone === 'success' ? theme.success : tone === 'error' ? theme.error : tone === 'warning' ? theme.warning : theme.textSecondary;
  return (
    <View style={styles.line} accessibilityLabel={`${lastNudgeText(record, now)}. ${label}.`}>
      <MaterialIcons name="notifications-none" size={14} color={theme.textSecondary} />
      <Text style={{ fontSize: 12, color: theme.textSecondary, flexShrink: 1 }}>
        {lastNudgeText(record, now)}: “{templateLabel(record.template)}” ·{' '}
        <Text style={{ color, fontWeight: '600' }}>{label}</Text>
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 36,
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
});
