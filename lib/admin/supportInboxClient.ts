// lib/admin/supportInboxClient.ts — the admin Support inbox (COM-03).
//
// Support cases (support_cases: opened by the website, email replies and the
// geocoder), user bug reports (feedback_reports) and ideas (feature_requests),
// all through admin-gated RPCs from supabase/migrations/20261211150200:
//   admin_support_cases, admin_support_case_notes, admin_assign_support_case,
//   admin_add_support_case_note, admin_reply_support_case,
//   admin_resolve_support_case, admin_support_feedback.
//
// Every decision (take, note, reply, resolve) is written to admin_action_log
// by the database, with the admin's id. A failed read throws, and the screen
// says "Couldn't check <source>", never 0.
import { supabase } from '../supabase';
import type { AdminMetricClass } from './adminOverviewClient';

export type SupportCaseStatus = 'open' | 'in_progress' | 'resolved';
export type SupportCaseFilter = 'open' | 'resolved';
export type SupportNoteKind = 'note' | 'reply' | 'resolution';
export type SupportFeedbackSource = 'feedback' | 'ideas';

export interface SupportCase {
  id: string;
  kind: string;
  channel: string;
  status: SupportCaseStatus;
  summary: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string | null;
  ageHours: number | null;
  posterId: string | null;
  posterName: string | null;
  canReply: boolean;
  cls: string;
  bountyId: string | null;
  bountyTitle: string | null;
  assignedTo: string | null;
  assignedName: string | null;
  assignedAt: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  noteCount: number;
  lastNoteAt: string | null;
}

export interface SupportCaseList {
  items: SupportCase[];
  counts: { open: number; inProgress: number; resolved: number; oldestOpenAt: string | null };
}

export interface SupportNote {
  id: string;
  kind: SupportNoteKind;
  body: string;
  createdAt: string;
  adminId: string | null;
  adminName: string | null;
}

export interface SupportFeedbackItem {
  id: string;
  userId: string | null;
  userName: string | null;
  cls: string;
  title: string;
  description: string;
  status: string;
  waiting: boolean;
  createdAt: string;
  ageHours: number | null;
  screenshotUrl: string | null;
  appVersion: string | null;
  platform: string | null;
}

export interface SupportFeedbackList {
  items: SupportFeedbackItem[];
  counts: { waiting: number; total: number };
}

/** Plain words for each case kind. The database name shows on hover / in the glossary. */
export const CASE_KIND_LABEL: Record<string, string> = {
  email_reply: 'Replied to one of our emails',
  email_reply_unmatched: 'Email reply we could not match to a job',
  web_contact: 'Asked for a person on the website',
  problem_report: 'Reported a problem with the work',
  completion_without_submission: 'Says the job is done, but the helper never sent the work',
  release_blocked: 'Approved the work, but the payment could not start',
  geocode_failed: 'In-person job with no usable address',
  wallet_card_refund: 'Card refund to look at',
};

export function caseKindLabel(kind: string): string {
  return CASE_KIND_LABEL[kind] ?? kind.replace(/_/g, ' ');
}

export const CASE_STATUS_LABEL: Record<SupportCaseStatus, string> = {
  open: 'Open',
  in_progress: 'Being handled',
  resolved: 'Resolved',
};

const FEEDBACK_STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  in_progress: 'Being looked at',
  resolved: 'Resolved',
  closed: 'Closed',
  submitted: 'New',
  planned: 'Planned',
  completed: 'Done',
  declined: 'Declined',
};

export function feedbackStatusLabel(status: string): string {
  return FEEDBACK_STATUS_LABEL[status] ?? status;
}

/** "5h", "3d 4h", "12d" */
export function formatCaseAge(hours: number | null): string {
  if (hours == null) return '';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.floor(hours)}h`;
  const days = Math.floor(hours / 24);
  const rest = Math.floor(hours - days * 24);
  return days < 7 && rest > 0 ? `${days}d ${rest}h` : `${days}d`;
}

export type SupportLinkState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ok'; open: number; oldestAt: string | null };

/** The People list's door to the inbox: "Support inbox · 3 open, oldest 2d". */
export function supportLinkText(state: SupportLinkState, now: number = Date.now()): string {
  if (state.kind === 'loading') return 'Support inbox';
  if (state.kind === 'error') return "Support inbox · couldn't check open cases";
  if (state.open === 0) return 'Support inbox · nothing open';
  const oldest = state.oldestAt ? formatCaseAge((now - new Date(state.oldestAt).getTime()) / 3_600_000) : null;
  return `Support inbox · ${state.open} open${oldest ? `, oldest ${oldest}` : ''}`;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function mapSupportCase(raw: unknown): SupportCase {
  const r = obj(raw);
  const status = r.status === 'in_progress' || r.status === 'resolved' ? r.status : 'open';
  return {
    id: String(r.id),
    kind: String(r.kind ?? ''),
    channel: String(r.channel ?? ''),
    status,
    summary: str(r.summary),
    metadata: obj(r.metadata),
    createdAt: String(r.created_at ?? ''),
    updatedAt: str(r.updated_at),
    ageHours: num(r.age_hours),
    posterId: str(r.poster_id),
    posterName: str(r.poster_name),
    canReply: r.can_reply === true,
    cls: str(r.cls) ?? 'unknown',
    bountyId: str(r.bounty_id),
    bountyTitle: str(r.bounty_title),
    assignedTo: str(r.assigned_to),
    assignedName: str(r.assigned_name),
    assignedAt: str(r.assigned_at),
    resolvedAt: str(r.resolved_at),
    resolvedBy: str(r.resolved_by),
    resolvedByName: str(r.resolved_by_name),
    noteCount: num(r.note_count) ?? 0,
    lastNoteAt: str(r.last_note_at),
  };
}

export function mapSupportCaseList(raw: unknown): SupportCaseList {
  const r = obj(raw);
  const counts = obj(r.counts);
  return {
    items: (Array.isArray(r.items) ? r.items : []).map(mapSupportCase),
    counts: {
      open: num(counts.open) ?? 0,
      inProgress: num(counts.in_progress) ?? 0,
      resolved: num(counts.resolved) ?? 0,
      oldestOpenAt: str(counts.oldest_open_at),
    },
  };
}

export function mapSupportNotes(raw: unknown): { case: SupportCase; notes: SupportNote[] } {
  const r = obj(raw);
  return {
    case: mapSupportCase(r.case),
    notes: (Array.isArray(r.notes) ? r.notes : []).map((n) => {
      const x = obj(n);
      const kind = x.kind === 'reply' || x.kind === 'resolution' ? x.kind : 'note';
      return {
        id: String(x.id),
        kind,
        body: String(x.body ?? ''),
        createdAt: String(x.created_at ?? ''),
        adminId: str(x.admin_id),
        adminName: str(x.admin_name),
      };
    }),
  };
}

export function mapSupportFeedback(raw: unknown): SupportFeedbackList {
  const r = obj(raw);
  const counts = obj(r.counts);
  return {
    items: (Array.isArray(r.items) ? r.items : []).map((i) => {
      const x = obj(i);
      return {
        id: String(x.id),
        userId: str(x.user_id),
        userName: str(x.user_name),
        cls: str(x.cls) ?? 'unknown',
        title: String(x.title ?? ''),
        description: String(x.description ?? ''),
        status: String(x.status ?? ''),
        waiting: x.waiting === true,
        createdAt: String(x.created_at ?? ''),
        ageHours: num(x.age_hours),
        screenshotUrl: str(x.screenshot_url),
        appVersion: str(x.app_version),
        platform: str(x.platform),
      };
    }),
    counts: { waiting: num(counts.waiting) ?? 0, total: num(counts.total) ?? 0 },
  };
}

function fail(error: { message?: string } | null, fallback: string): never {
  throw new Error(error?.message || fallback);
}

export const supportInboxClient = {
  async listCases(status: SupportCaseFilter, cls: AdminMetricClass = 'external', limit = 200): Promise<SupportCaseList> {
    const { data, error } = await supabase.rpc('admin_support_cases', { p_status: status, p_class: cls, p_limit: limit });
    if (error) fail(error, 'admin_support_cases failed');
    return mapSupportCaseList(data);
  },

  async caseHistory(caseId: string): Promise<{ case: SupportCase; notes: SupportNote[] }> {
    const { data, error } = await supabase.rpc('admin_support_case_notes', { p_case_id: caseId });
    if (error) fail(error, 'admin_support_case_notes failed');
    return mapSupportNotes(data);
  },

  /** Take the case yourself (no adminId) or give it to another admin. Logged. */
  async assign(caseId: string, adminId?: string): Promise<SupportCase> {
    const { data, error } = await supabase.rpc('admin_assign_support_case', {
      p_case_id: caseId,
      p_admin_id: adminId ?? null,
    });
    if (error) fail(error, 'Could not assign the case');
    return mapSupportCase(data);
  },

  /** An internal note: only admins see it. Logged. */
  async addNote(caseId: string, body: string): Promise<void> {
    const trimmed = body.trim();
    if (!trimmed) throw new Error('Write the note first');
    const { error } = await supabase.rpc('admin_add_support_case_note', { p_case_id: caseId, p_body: trimmed });
    if (error) fail(error, 'Could not save the note');
  },

  /**
   * Sends the person a notice (bell, push and email) through
   * send_system_notification('support_case_reply'). Logged. `alreadySent`
   * is true when the same reply went out in the last 2 minutes.
   */
  async reply(caseId: string, body: string): Promise<{ alreadySent: boolean }> {
    const trimmed = body.trim();
    if (!trimmed) throw new Error('Write the reply first');
    const { data, error } = await supabase.rpc('admin_reply_support_case', { p_case_id: caseId, p_body: trimmed });
    if (error) fail(error, 'Could not send the reply');
    return { alreadySent: obj(data).already_sent === true };
  },

  /** Sets resolved_by / resolved_at. A note saying how is required. Logged. */
  async resolve(caseId: string, note: string): Promise<{ alreadyResolved: boolean }> {
    const trimmed = note.trim();
    if (!trimmed) throw new Error('Say how it was resolved');
    const { data, error } = await supabase.rpc('admin_resolve_support_case', { p_case_id: caseId, p_note: trimmed });
    if (error) fail(error, 'Could not resolve the case');
    return { alreadyResolved: obj(data).already_resolved === true };
  },

  async listFeedback(
    source: SupportFeedbackSource,
    cls: AdminMetricClass = 'external',
    limit = 200
  ): Promise<SupportFeedbackList> {
    const { data, error } = await supabase.rpc('admin_support_feedback', { p_source: source, p_class: cls, p_limit: limit });
    if (error) fail(error, 'admin_support_feedback failed');
    return mapSupportFeedback(data);
  },
};
