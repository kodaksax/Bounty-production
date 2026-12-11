// lib/admin/needsAttentionClient.ts — the admin Today inbox.
//
// admin_needs_attention(p_class) (supabase/migrations/20261210140100) returns
// one row per item and one row per source it checked. This file shapes those
// rows for app/admin/today.tsx; it does no counting of its own beyond what the
// screen shows, so the inbox number is always the number of rows on screen.
//
// Rules this file enforces (Admin Operations Audit 2026-12-01, OPS-01, UX-06):
//  - A source that failed is "Couldn't check <source>", never an empty inbox.
//  - The empty state names every source that was checked.
//  - Snoozed rows are kept, shown apart and not counted.
//  - App words in copy: "offer", "helper". Database names only in the glossary.
import { ROUTES } from '../routes';
import { supabase } from '../supabase';
import type { AdminMetricClass } from './adminOverviewClient';

export type AttentionBucket = 'B1' | 'B2' | 'B3' | 'B4' | 'B5' | 'B6' | 'B7' | 'B8' | 'B9' | 'B10';
export type AttentionUrgency = 'now' | 'today' | 'this_week' | 'watch';
export type AttentionWaitingOn = 'poster' | 'helper' | 'admin' | 'system';

export interface AttentionItem {
  key: string;
  bucket: AttentionBucket;
  urgency: AttentionUrgency;
  source: string;
  bountyId: string | null;
  userId: string | null;
  posterId: string | null;
  helperId: string | null;
  title: string;
  cls: string | null;
  waitingOn: AttentionWaitingOn;
  since: string | null;
  ageHours: number | null;
  dueAt: string | null;
  amount: number | null;
  count: number | null;
  reason: string;
  suggestedAction: string;
  queue: string | null;
  facts: Record<string, unknown>;
  snoozedUntil: string | null;
  snoozeNote: string | null;
}

export interface AttentionSource {
  source: string;
  ok: boolean;
  error: string | null;
}

export interface NeedsAttention {
  items: AttentionItem[];
  sources: AttentionSource[];
}

/* ─────────────────────────── Vocabulary ─────────────────────────── */

export interface BucketInfo {
  title: string;
  /** Plain-language rule, shown in the glossary. */
  rule: string;
  /** The SQL terms, for the glossary only. */
  dbTerms: string;
}

export const BUCKET_INFO: Record<AttentionBucket, BucketInfo> = {
  B1: {
    title: 'Money on a dead job',
    rule: 'The job was cancelled, archived or deleted and money is still held for it.',
    dbTerms: "bounties.status in (cancelled, archived, deleted) and fn_admin_held_money().held > 0",
  },
  B2: {
    title: 'Offers about to close',
    rule: 'Offers the poster never opened that close within 24 hours.',
    dbTerms: "bounty_requests pending, poster_interacted_at null, created_at + request_expiry_hours within 24h",
  },
  B3: {
    title: 'Work waiting for review',
    rule: 'The helper sent the work 72+ hours ago and the poster has not reviewed it.',
    dbTerms: "completion_submissions.status = 'pending' and submitted_at older than 72h",
  },
  B4: {
    title: 'Helper gone quiet',
    rule: 'A helper was hired and has sent no work and no message for 7+ days.',
    dbTerms: "bounties in_progress, no completion_submissions, no non-system message from accepted_by for 7 days",
  },
  B5: {
    title: 'Cancellation requested',
    rule: 'Someone asked to cancel. After 48 hours it waits on an admin.',
    dbTerms: "bounties.status = 'cancellation_requested', latest bounty_cancellations row",
  },
  B6: {
    title: 'Listing gone stale',
    rule: 'Open for 14+ days and the poster has not been seen for 7+ days.',
    dbTerms: "bounties open, created_at older than 14d, profiles.last_session_at older than 7d",
  },
  B7: {
    title: 'No offers yet',
    rule: 'Open for 5+ days with no offers at all.',
    dbTerms: 'bounties open, created_at older than 5d, no bounty_requests',
  },
  B8: {
    title: "Payment can't be verified",
    rule: 'Marked done or approved, but no payment to the helper is recorded.',
    dbTerms: 'hired and (completed or approved), not honor, no completed v1 release and no v2 stripe_transfer_id',
  },
  B9: {
    title: "Records don't agree",
    rule: 'The job’s records contradict each other, for example completed with no helper.',
    dbTerms: 'completed / in_progress with accepted_by null, accepted_by = poster_id, pending offers on a closed job',
  },
  B10: {
    title: 'Queues',
    rule: 'Moderation, reports, disputes, ID reviews, support cases and held helper payments.',
    dbTerms: 'bounty_moderation, reports, bounty_disputes, profiles.id_verification_status, support_cases, trust_review_queue',
  },
};

export const URGENCY_ORDER: AttentionUrgency[] = ['now', 'today', 'this_week', 'watch'];

export const URGENCY_TITLE: Record<AttentionUrgency, string> = {
  now: 'Now',
  today: 'Today',
  this_week: 'This week',
  watch: 'Watch',
};

export const WAITING_ON_LABEL: Record<AttentionWaitingOn, string> = {
  poster: 'waiting on the poster',
  helper: 'waiting on the helper',
  admin: 'waiting on us',
  system: 'waiting on helpers to offer',
};

/** Human names for every source admin_needs_attention() checks. */
export const SOURCE_LABEL: Record<string, string> = {
  held_money: 'held money',
  offers: 'offers',
  submitted_work: 'submitted work',
  hired_jobs: 'hired jobs',
  cancellations: 'cancellation requests',
  open_listings: 'open listings',
  payments: 'helper payments',
  data_checks: 'record checks',
  moderation: 'the moderation queue',
  reports: 'reports',
  disputes: 'disputes',
  id_reviews: 'ID reviews',
  support_cases: 'support cases',
  earnings_holds: 'held helper payments',
  snoozes: 'snoozes',
};

export function sourceLabel(source: string): string {
  return SOURCE_LABEL[source] ?? source.replace(/_/g, ' ');
}

/* ─────────────────────────── Filters ─────────────────────────── */

/**
 * The Liquidity Board and Review Queue live on as filters of Today, so their
 * old routes redirect here with ?filter=.
 */
export const TODAY_FILTERS = ['all', 'liquidity', 'hired', 'review', 'money', 'checks'] as const;
export type TodayFilter = (typeof TODAY_FILTERS)[number];

export const TODAY_FILTER_LABEL: Record<TodayFilter, string> = {
  all: 'All',
  liquidity: 'Liquidity',
  hired: 'Hired jobs',
  review: 'Review',
  money: 'Money',
  checks: 'Checks & queues',
};

/** Review = what the Review Queue held: overdue work, disputes, held helper payments. */
export function matchesFilter(item: AttentionItem, filter: TodayFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'liquidity':
      return item.bucket === 'B2' || item.bucket === 'B6' || item.bucket === 'B7';
    case 'hired':
      return item.bucket === 'B4' || item.bucket === 'B5';
    case 'review':
      return item.bucket === 'B3' || item.queue === 'disputes' || item.queue === 'earnings_holds';
    case 'money':
      return item.bucket === 'B1' || item.bucket === 'B8';
    case 'checks':
      return (
        item.bucket === 'B9' ||
        (item.bucket === 'B10' && item.queue !== 'disputes' && item.queue !== 'earnings_holds')
      );
    default:
      return true;
  }
}

/** The sources whose rows a filter can show, for its empty state. */
export function sourcesForFilter(filter: TodayFilter): string[] | null {
  switch (filter) {
    case 'liquidity':
      return ['offers', 'open_listings'];
    case 'hired':
      return ['hired_jobs', 'cancellations'];
    case 'review':
      return ['submitted_work', 'disputes', 'earnings_holds'];
    case 'money':
      return ['held_money', 'payments'];
    case 'checks':
      return ['data_checks', 'moderation', 'reports', 'id_reviews', 'support_cases'];
    default:
      return null;
  }
}

export function parseTodayFilter(value: unknown): TodayFilter {
  const v = Array.isArray(value) ? value[0] : value;
  return (TODAY_FILTERS as readonly string[]).includes(v as string) ? (v as TodayFilter) : 'all';
}

/* ─────────────────────────── Shaping ─────────────────────────── */

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function mapNeedsAttention(rows: unknown): NeedsAttention {
  const items: AttentionItem[] = [];
  const sources: AttentionSource[] = [];
  for (const raw of Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []) {
    if (raw.row_kind === 'source') {
      sources.push({ source: String(raw.source), ok: raw.source_ok === true, error: str(raw.source_error) });
      continue;
    }
    if (raw.row_kind !== 'item') continue;
    items.push({
      key: String(raw.item_key),
      bucket: raw.bucket as AttentionBucket,
      urgency: (URGENCY_ORDER as string[]).includes(raw.urgency as string)
        ? (raw.urgency as AttentionUrgency)
        : 'watch',
      source: String(raw.source ?? ''),
      bountyId: str(raw.bounty_id),
      userId: str(raw.user_id),
      posterId: str(raw.poster_id),
      helperId: str(raw.helper_id),
      title: str(raw.title) ?? 'Untitled job',
      cls: str(raw.cls),
      waitingOn: (raw.waiting_on as AttentionWaitingOn) ?? 'admin',
      since: str(raw.since),
      ageHours: num(raw.age_hours),
      dueAt: str(raw.due_at),
      amount: num(raw.amount),
      count: num(raw.item_count),
      reason: str(raw.reason) ?? '',
      // admin_needs_attention (20261210140100) still says the support queue
      // has no screen; it has one now (20261211150200). Fixed here rather
      // than redefining that function for one sentence.
      suggestedAction:
        raw.queue === 'support_cases'
          ? 'Open the Support inbox: oldest first, take it, reply or resolve.'
          : str(raw.suggested_action) ?? '',
      queue: str(raw.queue),
      facts: (raw.facts && typeof raw.facts === 'object' ? raw.facts : {}) as Record<string, unknown>,
      snoozedUntil: str(raw.snoozed_until),
      snoozeNote: str(raw.snooze_note),
    });
  }
  return { items, sources };
}

export function isSnoozed(item: AttentionItem, now: Date = new Date()): boolean {
  return item.snoozedUntil != null && new Date(item.snoozedUntil).getTime() > now.getTime();
}

/** The inbox number: rows on screen, not snoozed. Always the sum of the groups shown. */
export function inboxCount(items: AttentionItem[], now: Date = new Date()): number {
  return items.filter((i) => !isSnoozed(i, now)).length;
}

export interface UrgencyGroup {
  urgency: AttentionUrgency;
  title: string;
  items: AttentionItem[];
}

/** Now / Today / This week / Watch, oldest first inside each. Empty groups dropped. */
export function groupByUrgency(items: AttentionItem[], now: Date = new Date()): UrgencyGroup[] {
  return URGENCY_ORDER.map((urgency) => ({
    urgency,
    title: URGENCY_TITLE[urgency],
    items: items
      .filter((i) => i.urgency === urgency && !isSnoozed(i, now))
      .sort((a, b) => (b.ageHours ?? 0) - (a.ageHours ?? 0)),
  })).filter((g) => g.items.length > 0);
}

export function failedSources(sources: AttentionSource[]): AttentionSource[] {
  return sources.filter((s) => !s.ok);
}

/** "Couldn't check offers" */
export function couldntCheckText(source: AttentionSource): string {
  return `Couldn't check ${sourceLabel(source.source)}`;
}

/**
 * The empty state. Lists every source that was checked; a failed source is
 * never part of "nothing waiting".
 */
export function emptyStateText(sources: AttentionSource[], only?: string[] | null): string {
  const checked = sources
    .filter((s) => s.ok && s.source !== 'snoozes' && (!only || only.includes(s.source)))
    .map((s) => sourceLabel(s.source));
  if (checked.length === 0) return 'Nothing could be checked.';
  return `Nothing waiting. Checked: ${checked.join(', ')}.`;
}

/** "5h", "3d 4h", "12d" */
export function formatAge(hours: number | null): string {
  if (hours == null) return '';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.floor(hours)}h`;
  const days = Math.floor(hours / 24);
  const rest = Math.floor(hours - days * 24);
  return days < 7 && rest > 0 ? `${days}d ${rest}h` : `${days}d`;
}

/** "closes in 12h" / "was due 3h ago", for rows that have a deadline. */
export function dueText(item: AttentionItem, now: Date = new Date()): string | null {
  if (!item.dueAt) return null;
  const hours = (new Date(item.dueAt).getTime() - now.getTime()) / 3_600_000;
  if (item.bucket === 'B2') return hours > 0 ? `closes in ${formatAge(hours)}` : `was due ${formatAge(-hours)} ago`;
  return hours > 0 ? `due in ${formatAge(hours)}` : `overdue ${formatAge(-hours)}`;
}

/** Where "Open" goes. Bounty rows open the bounty (B1 included: no refund buttons). */
export function openRoute(item: AttentionItem): string | null {
  if (item.bountyId) return ROUTES.ADMIN.BOUNTY_DETAIL(item.bountyId);
  switch (item.queue) {
    case 'moderation':
      return ROUTES.ADMIN.TRUST_SAFETY_TAB('listings');
    case 'reports':
      return ROUTES.ADMIN.TRUST_SAFETY_TAB('reports');
    case 'disputes':
      return ROUTES.ADMIN.TRUST_SAFETY_TAB('disputes');
    case 'id_reviews':
      return ROUTES.ADMIN.TRUST_SAFETY_TAB('id_reviews');
    case 'earnings_holds':
      return ROUTES.ADMIN.REVIEW_ACTIONS;
    case 'support_cases':
      return ROUTES.ADMIN.SUPPORT.INBOX;
    default:
      return null;
  }
}

/* ─────────────────────────── RPCs ─────────────────────────── */

export const needsAttentionClient = {
  async fetch(cls: AdminMetricClass = 'external'): Promise<NeedsAttention> {
    const { data, error } = await supabase.rpc('admin_needs_attention', { p_class: cls });
    if (error) throw new Error(error.message ?? 'admin_needs_attention failed');
    return mapNeedsAttention(data);
  },

  /** Hides one item for `hours` (default 24) with a required note. Logged in the Audit Log. */
  async snooze(itemKey: string, note: string, hours = 24): Promise<string> {
    const trimmed = note.trim();
    if (!trimmed) throw new Error('Add a note saying why');
    const { data, error } = await supabase.rpc('admin_snooze_attention_item', {
      p_item_key: itemKey,
      p_note: trimmed,
      p_hours: hours,
    });
    if (error) throw new Error(error.message ?? 'Snooze failed');
    return String(data);
  },
};
