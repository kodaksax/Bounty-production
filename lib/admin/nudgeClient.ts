// lib/admin/nudgeClient.ts — reminders from the admin console (OPS-03, prompt 12).
//
//   admin_nudge_options(bounty)   the people on a job, every template with its
//                                 exact preview or why it doesn't fit, and the
//                                 latest nudge per person
//   admin_send_nudge(...)         one nudge per job per person per 24h; goes
//                                 through send_system_notification
//                                 ('admin_nudge'): bell row + push/email outbox
//   admin_nudge_history(ids[])    latest nudge per job and person, with its
//                                 delivery outcome, for the Today rows
//
// The copy is composed on the server, so the confirm sheet previews exactly
// what is sent. This file only names things and maps rows.
// App words: "offer", "helper". A history read that fails is "couldn't check",
// never "not nudged".
import type { AttentionItem } from './needsAttentionClient';
import { supabase } from '../supabase';

export const NUDGE_TEMPLATES = [
  'poster_unopened_offers',
  'poster_no_offers',
  'poster_review_waiting',
  'helper_silent',
  'cancel_request',
] as const;
export type NudgeTemplate = (typeof NUDGE_TEMPLATES)[number];
export type NudgeRole = 'poster' | 'helper';

/** What the operator picks from: short, in the app's words. */
export const NUDGE_TEMPLATE_LABEL: Record<NudgeTemplate, string> = {
  poster_unopened_offers: 'Answer the offers',
  poster_no_offers: 'No offers yet: add details',
  poster_review_waiting: 'Check the finished work',
  helper_silent: 'Send the poster an update',
  cancel_request: 'Answer the request to cancel',
};

/** Rate limit, mirrored from admin_send_nudge. */
export const NUDGE_WINDOW_HOURS = 24;

export interface NudgeOption {
  template: string;
  userId: string;
  role: NudgeRole | null;
  username: string | null;
  eligible: boolean;
  refusal: string | null;
  title: string | null;
  body: string | null;
  opens: string | null;
}

export type NudgeState =
  | 'missing'
  | 'in_app_only'
  | 'queued'
  | 'sending'
  | 'failed'
  | 'sent'
  | 'sent_push_failed';

export interface NudgeOutcome {
  state: NudgeState | string;
  seen: boolean;
  outboxStatus: string | null;
  attempts: number | null;
  lastError: string | null;
  pushError: string | null;
  emailError: string | null;
  updatedAt: string | null;
}

export interface NudgeRecord {
  nudgeId: string;
  bountyId: string;
  userId: string;
  role: NudgeRole | null;
  template: string;
  title: string;
  body: string;
  note: string | null;
  sentAt: string;
  nextAllowedAt: string;
  nudgesSent: number;
  outcome: NudgeOutcome | null;
}

export interface NudgePerson {
  userId: string;
  role: NudgeRole;
  username: string | null;
}

export interface NudgeOptions {
  bountyId: string;
  exists: boolean;
  title: string | null;
  people: NudgePerson[];
  options: NudgeOption[];
  recent: NudgeRecord[];
}

export interface NudgeSent {
  nudgeId: string;
  title: string;
  body: string;
  sentAt: string;
  nextAllowedAt: string;
  notificationId: string | null;
  outboxId: string | null;
}

/** An RPC refusal, with the Postgres code kept so the sheet can word it. */
export class NudgeError extends Error {
  code: string | null;
  details: string | null;
  constructor(message: string, code: string | null, details: string | null) {
    super(message);
    this.name = 'NudgeError';
    this.code = code;
    this.details = details;
  }
}

/* ─────────────────────────── Mapping ─────────────────────────── */

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function role(v: unknown): NudgeRole | null {
  return v === 'poster' || v === 'helper' ? v : null;
}

export function mapOutcome(raw: unknown): NudgeOutcome | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    state: str(o.state) ?? 'missing',
    seen: o.seen === true,
    outboxStatus: str(o.outbox_status),
    attempts: typeof o.attempts === 'number' ? o.attempts : null,
    lastError: str(o.last_error),
    pushError: str(o.push_error),
    emailError: str(o.email_error),
    updatedAt: str(o.updated_at),
  };
}

export function mapRecord(raw: unknown): NudgeRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const nudgeId = str(r.nudge_id);
  const bountyId = str(r.bounty_id);
  const userId = str(r.user_id);
  const sentAt = str(r.sent_at);
  if (!nudgeId || !bountyId || !userId || !sentAt) return null;
  return {
    nudgeId,
    bountyId,
    userId,
    role: role(r.role),
    template: String(r.template ?? ''),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    note: str(r.note),
    sentAt,
    nextAllowedAt: str(r.next_allowed_at) ?? new Date(Date.parse(sentAt) + NUDGE_WINDOW_HOURS * 3_600_000).toISOString(),
    nudgesSent: typeof r.nudges_sent === 'number' ? r.nudges_sent : Number(r.nudges_sent ?? 1) || 1,
    outcome: mapOutcome(r.outcome),
  };
}

export function mapOptions(raw: unknown): NudgeOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const arr = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  return {
    bountyId: String(o.bounty_id ?? ''),
    exists: o.exists !== false,
    title: str(o.title),
    people: arr(o.people)
      .map((p) => ({ userId: String(p.user_id ?? ''), role: role(p.role), username: str(p.username) }))
      .filter((p): p is NudgePerson => !!p.userId && p.role != null),
    options: arr(o.options).map((x) => ({
      template: String(x.template ?? ''),
      userId: String(x.user_id ?? ''),
      role: role(x.role),
      username: str(x.username),
      eligible: x.eligible === true,
      refusal: str(x.refusal),
      title: str(x.title),
      body: str(x.body),
      opens: str(x.opens),
    })),
    recent: arr(o.recent).map(mapRecord).filter((r): r is NudgeRecord => r != null),
  };
}

/* ─────────────────────────── Words ─────────────────────────── */

export function templateLabel(template: string): string {
  return (NUDGE_TEMPLATE_LABEL as Record<string, string>)[template] ?? template.replace(/_/g, ' ');
}

const PUSH_ERROR_WORDS: Record<string, string> = {
  no_deliverable_token: 'no phone signed in for push',
  invalid_token_format: 'their push token is broken',
  push_send_error: 'the push service refused it',
};

export type OutcomeTone = 'success' | 'warning' | 'error' | 'neutral';

/** "Sent · seen in the app", "Waiting to send", "Couldn't send: …". */
export function outcomeText(outcome: NudgeOutcome | null): { label: string; tone: OutcomeTone } {
  if (!outcome) return { label: "Couldn't check delivery", tone: 'warning' };
  const seen = outcome.seen ? ' · seen in the app' : '';
  switch (outcome.state) {
    case 'sent':
      return { label: `Sent${seen}`, tone: 'success' };
    case 'sent_push_failed':
      return {
        label: `In the app, but push didn't reach a phone (${PUSH_ERROR_WORDS[outcome.pushError ?? ''] ?? outcome.pushError ?? 'unknown'})${seen}`,
        tone: 'warning',
      };
    case 'queued':
      return { label: `Waiting to send${seen}`, tone: 'neutral' };
    case 'sending':
      return { label: `Sending${seen}`, tone: 'neutral' };
    case 'failed':
      return { label: `Couldn't send push or email${outcome.lastError ? `: ${outcome.lastError}` : ''}${seen}`, tone: 'error' };
    case 'in_app_only':
      return { label: `In the app only: push and email were not queued${seen}`, tone: 'warning' };
    case 'missing':
      return { label: "Couldn't check delivery: the notice is gone", tone: 'warning' };
    default:
      return { label: `${String(outcome.state).replace(/_/g, ' ')}${seen}`, tone: 'neutral' };
  }
}

/** "5h", "2d" */
export function shortAge(fromIso: string, now: Date = new Date()): string {
  const hours = Math.max(0, (now.getTime() - Date.parse(fromIso)) / 3_600_000);
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.floor(hours)}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function canNudgeAgain(record: NudgeRecord | null | undefined, now: Date = new Date()): boolean {
  return !record || Date.parse(record.nextAllowedAt) <= now.getTime();
}

/** "Nudged the poster 3h ago" */
export function lastNudgeText(record: NudgeRecord, now: Date = new Date()): string {
  const who = record.role === 'helper' ? 'the helper' : record.role === 'poster' ? 'the poster' : 'this person';
  const times = record.nudgesSent > 1 ? ` (${record.nudgesSent} nudges so far)` : '';
  return `Nudged ${who} ${shortAge(record.sentAt, now)} ago${times}`;
}

/** "Nudge again in 19h" while the 24h window is open. */
export function nextNudgeText(record: NudgeRecord, now: Date = new Date()): string | null {
  const hours = (Date.parse(record.nextAllowedAt) - now.getTime()) / 3_600_000;
  if (hours <= 0) return null;
  return hours < 1 ? `Nudge again in ${Math.max(1, Math.ceil(hours * 60))}m` : `Nudge again in ${Math.ceil(hours)}h`;
}

/** The sheet's words for a refused send. */
export function nudgeErrorText(err: unknown): { title: string; message: string } {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : null;
  const message = typeof e?.message === 'string' && e.message ? e.message : String(err);
  switch (code) {
    case 'BN429':
      return { title: 'Already nudged today', message };
    case '55000':
      return { title: "This reminder doesn't fit right now", message: `${message} Pull to refresh: the job has moved on.` };
    case '42501':
      return { title: 'Not allowed', message: 'Only an admin can send nudges. Your session may have expired.' };
    default:
      return { title: "Couldn't send the nudge", message };
  }
}

/* ─────────────────────── Today rows → nudges ─────────────────────── */

export interface NudgeTarget {
  userId: string;
  role: NudgeRole;
  /** The template that matches the row; the server still has the last word. */
  preferred: NudgeTemplate | null;
}

/**
 * Which people a Today row can nudge. Only rows where a person can unblock the
 * job: offers, work to review, a quiet helper, a request to cancel, a listing
 * with no offers. Money and record checks wait on us, not on them.
 */
export function nudgeTargetsForItem(item: AttentionItem): NudgeTarget[] {
  if (!item.bountyId) return [];
  const poster = item.posterId;
  switch (item.bucket) {
    case 'B2':
      return poster ? [{ userId: poster, role: 'poster', preferred: 'poster_unopened_offers' }] : [];
    case 'B3':
      return poster ? [{ userId: poster, role: 'poster', preferred: 'poster_review_waiting' }] : [];
    case 'B4':
      return item.helperId ? [{ userId: item.helperId, role: 'helper', preferred: 'helper_silent' }] : [];
    case 'B5': {
      // The person who has to answer. After 48h the row waits on us (no userId),
      // so it comes from who asked: the other side still hasn't answered. When
      // that is unknown, offer both and let the server refuse the wrong one.
      const askedBy = item.facts.requested_by;
      const posterTarget: NudgeTarget[] = poster
        ? [{ userId: poster, role: 'poster', preferred: 'cancel_request' }]
        : [];
      const helperTarget: NudgeTarget[] = item.helperId
        ? [{ userId: item.helperId, role: 'helper', preferred: 'cancel_request' }]
        : [];
      if (item.userId) return item.userId === poster ? posterTarget : helperTarget;
      if (askedBy === 'poster') return helperTarget;
      if (askedBy === 'helper') return posterTarget;
      return [...posterTarget, ...helperTarget];
    }
    case 'B6':
      return poster ? [{ userId: poster, role: 'poster', preferred: null }] : [];
    case 'B7':
      return poster ? [{ userId: poster, role: 'poster', preferred: 'poster_no_offers' }] : [];
    default:
      return [];
  }
}

/** The template to send: the row's own if it fits, the only one that fits, or null (ask). */
export function pickTemplate(
  options: NudgeOption[],
  userId: string,
  preferred: string | null
): { fitting: NudgeOption[]; chosen: NudgeOption | null } {
  const mine = options.filter((o) => o.userId === userId);
  const fitting = mine.filter((o) => o.eligible);
  const pref = preferred ? fitting.find((o) => o.template === preferred) : undefined;
  return { fitting, chosen: pref ?? (fitting.length === 1 ? fitting[0] : null) };
}

export function historyKey(bountyId: string, userId: string): string {
  return `${bountyId}:${userId}`;
}

/* ─────────────────────────── RPCs ─────────────────────────── */

function toError(error: { message?: string; code?: string; details?: string | null }, fallback: string): NudgeError {
  return new NudgeError(error.message || fallback, error.code ?? null, error.details ?? null);
}

export const nudgeClient = {
  async fetchOptions(bountyId: string): Promise<NudgeOptions> {
    const { data, error } = await supabase.rpc('admin_nudge_options', { p_bounty_id: bountyId });
    if (error) throw toError(error, 'admin_nudge_options failed');
    return mapOptions(data);
  },

  async send(bountyId: string, userId: string, template: string, note?: string | null): Promise<NudgeSent> {
    const trimmed = note?.trim().slice(0, 500) || null;
    const { data, error } = await supabase.rpc('admin_send_nudge', {
      p_bounty_id: bountyId,
      p_user_id: userId,
      p_template: template,
      p_note: trimmed,
    });
    if (error) throw toError(error, 'admin_send_nudge failed');
    const r = (data ?? {}) as Record<string, unknown>;
    return {
      nudgeId: String(r.nudge_id ?? ''),
      title: String(r.title ?? ''),
      body: String(r.body ?? ''),
      sentAt: String(r.sent_at ?? new Date().toISOString()),
      nextAllowedAt: String(r.next_allowed_at ?? ''),
      notificationId: str(r.notification_id),
      outboxId: str(r.outbox_id),
    };
  },

  /** Latest nudge per job and person. 500 jobs per call, the server's cap. */
  async history(bountyIds: string[]): Promise<NudgeRecord[]> {
    const ids = [...new Set(bountyIds.filter(Boolean))];
    const out: NudgeRecord[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const { data, error } = await supabase.rpc('admin_nudge_history', { p_bounty_ids: ids.slice(i, i + 500) });
      if (error) throw toError(error, 'admin_nudge_history failed');
      for (const raw of Array.isArray(data) ? data : []) {
        const rec = mapRecord(raw);
        if (rec) out.push(rec);
      }
    }
    return out;
  },
};
