// lib/admin/adminDataClient.ts - Admin data client (Supabase-backed)
//
// Column-mapping note (2026-08): the row mappers below used to read a set of
// columns that do not exist on the production schema --
// `bounties.creator_id`, `bounties.hunter_id`, `bounties.flagged_count`,
// `wallet_transactions.to_user_id`, and five `profiles.*` counter columns.
// Every one of those silently resolved to `undefined` and was then defaulted,
// so the admin panel rendered "Accepted By: (hidden)", "Flagged 0 times" and
// an all-zero user activity/financial summary regardless of the real data.
// The mappers now read the actual columns (`poster_id`, `accepted_by`,
// `user_id`/`receiver_id`) and the per-user aggregates are computed
// server-side by the admin-profiles Edge Function.
import { supabase } from '../supabase';
import { deriveVerificationStatus } from '../utils/verification-badges';
import { parseBountyAttachments, type ParsedBountyAttachments } from './bounty-attachments';
import { parseLegacyIdQueueSummary, type LegacyIdQueueSummary } from './legacyIdQueue';
import { normalizeProofItems } from './proof-items';
import {
  ADMIN_PAGE_SIZE,
  type AdminBounty,
  type AdminBountyFilters,
  type AdminBountyRelations,
  type AdminBountyRequest,
  type AdminCompletionSubmission,
  type AdminBountyStatus,
  type AdminPage,
  type AdminTransaction,
  type AdminTransactionFilters,
  type AdminUserFilters,
  type AdminUserSummary,
} from '../types-admin';

// Violation types for guideline enforcement
export type ViolationType =
  | 'spam'
  | 'harassment'
  | 'inappropriate_content'
  | 'fraud'
  | 'guideline_violation'
  | 'other';

export interface SendWarningParams {
  userId: string;
  bountyId?: string;
  violationType: ViolationType;
  message: string;
}

/**
 * What an admin action that also tells the user actually did. The record (the
 * warning row, the status change) and the notice are two writes: the UI may
 * say "sent" only when `notified` is true, and must say "recorded, but not
 * delivered" otherwise.
 */
export interface AdminNoticeResult {
  /** The send_system_notification call succeeded (in-app row + outbox row). */
  notified: boolean;
  /** Why it did not, when it did not. Safe to show an operator. */
  notifyError?: string;
}

/**
 * Typed outcomes for an admin moderation action, so the UI can show accurate
 * copy instead of one generic "failed" message. Mirrors the error codes
 * `admin_moderation_transition` raises server-side:
 *  - 42501 (insufficient_privilege, from admin_assert_role())    -> NOT_ADMIN
 *  - P0002 (no_data_found, the bounty row does not exist)        -> BOUNTY_NOT_FOUND
 *  - 55000 (admin_set_bounty_status: money still held)           -> ESCROW_UNSETTLED
 *  - anything else (illegal transition, connection failure, ...) -> DATABASE_ERROR
 */
export type AdminModerationErrorCode = 'NOT_ADMIN' | 'BOUNTY_NOT_FOUND' | 'ESCROW_UNSETTLED' | 'DATABASE_ERROR';

export class AdminModerationError extends Error {
  code: AdminModerationErrorCode;
  constructor(code: AdminModerationErrorCode, message: string) {
    super(message);
    this.name = 'AdminModerationError';
    this.code = code;
  }
}

export interface RemoveBountyResult {
  /**
   * 'already_removed' when the bounty was already in the 'removed'
   * moderation state -- a repeat click against a stale admin list, or a race
   * with another admin session. Treated as a success, not a failure.
   */
  status: 'removed' | 'already_removed';
  bountyStatus: AdminBountyStatus;
}

/**
 * PostgREST rejects unescaped commas/parens inside an `or(...)` group, and a
 * `%` or `,` typed into an admin search box would otherwise either error the
 * request or silently widen the match. Strip the characters PostgREST treats
 * as structural and cap the length.
 */
function sanitizeSearchTerm(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/[(),*%\\]/g, ' ').replace(/\s+/g, ' ').slice(0, 120).trim();
}

function pageRange(filters?: { page?: number; pageSize?: number }): {
  from: number;
  to: number;
  pageSize: number;
} {
  const pageSize = Math.max(1, Math.min(filters?.pageSize ?? ADMIN_PAGE_SIZE, 200));
  const page = Math.max(0, filters?.page ?? 0);
  const from = page * pageSize;
  return { from, to: from + pageSize - 1, pageSize };
}

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

// Map DB row -> AdminBounty
function mapBounty(row: any): AdminBounty {
  const poster = row.poster ?? row.profiles ?? null;
  const hunter = row.hunter ?? null;
  return {
    id: row.id,
    // `poster_id` is the real column; `user_id` is a legacy duplicate that is
    // populated in lockstep, so it stays as a fallback for older rows.
    user_id: row.poster_id ?? row.user_id ?? '',
    posterUsername: poster?.username ?? poster?.display_name ?? row.username ?? undefined,
    title: row.title ?? '',
    description: row.description ?? '',
    amount: row.amount == null ? undefined : toNumber(row.amount),
    isForHonor: row.is_for_honor ?? false,
    location: row.location ?? undefined,
    category: row.category ?? undefined,
    createdAt: row.created_at ?? new Date().toISOString(),
    status: (row.status ?? 'open') as AdminBountyStatus,
    acceptedBy: row.accepted_by ?? undefined,
    acceptedUsername: hunter?.username ?? hunter?.display_name ?? undefined,
    completedAt: row.completed_at ?? undefined,
    deadline: row.deadline ?? undefined,
    isStale: row.is_stale ?? false,
    staleReason: row.stale_reason ?? undefined,
    lastModified: row.updated_at ?? undefined,
    attachments: row.attachments_json === undefined ? undefined : parseBountyAttachments(row.attachments_json),
  };
}

// Map DB row -> AdminUserSummary
function mapUser(row: any): AdminUserSummary {
  const stats = row.__stats ?? null;
  return {
    id: row.id,
    username: row.username ?? row.display_name ?? row.full_name ?? 'Unknown',
    displayName: row.display_name ?? row.full_name ?? undefined,
    email: row.email ?? undefined,
    avatar: row.avatar ?? undefined,
    joinDate: row.created_at ?? new Date().toISOString(),
    lastSeenAt: row.last_seen_at ?? row.last_session_at ?? undefined,
    // Not `profiles.verification_status`: that column is 'pending' for everyone.
    // `email_confirmed` lives in auth, so this never reads as 'trusted'.
    verificationStatus: deriveVerificationStatus({
      stripe_identity_status: row.stripe_identity_status ?? undefined,
      id_verification_status: row.id_verification_status ?? undefined,
      phone_verified: row.phone_verified === true,
      age_verified: row.age_verified === true,
      username: row.username,
      display_name: row.display_name,
      avatar_url: row.avatar,
      bio: row.about ?? row.bio,
    }),
    stripeIdentityStatus: row.stripe_identity_status ?? undefined,
    bountiesPosted: toNumber(stats?.bountiesPosted),
    bountiesAccepted: toNumber(stats?.bountiesAccepted),
    bountiesCompleted: toNumber(stats?.bountiesCompleted),
    totalSpent: toNumber(stats?.totalSpent),
    // Never $0: nothing to add up arrives as null (or 0 from an older
    // admin-profiles), and both mean there is no figure to show.
    totalEarned: toNumber(stats?.totalEarned) > 0 ? toNumber(stats?.totalEarned) : undefined,
    balance: toNumber(row.balance),
    balanceOnHold: toNumber(row.balance_on_hold),
    balanceFrozen: row.balance_frozen === true,
    status: (row.account_status ?? 'active') as AdminUserSummary['status'],
    statsLoaded: stats != null,
    restrictionReason: row.restriction_reason ?? undefined,
    stripeConnectAccountId: row.stripe_connect_account_id ?? undefined,
    payoutsEnabled: row.stripe_connect_payouts_enabled ?? row.payouts_enabled ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
  };
}

function mapTransaction(row: any): AdminTransaction {
  const from = row.from_profile ?? null;
  const to = row.to_profile ?? null;
  return {
    id: row.id,
    type: row.type,
    amount: toNumber(row.amount),
    bountyId: row.bounty_id ?? undefined,
    bountyTitle: row.bounty?.title ?? undefined,
    // `user_id` is the account the row is booked against. `sender_id` exists
    // on the table but has never been populated (0 rows), so it is not used.
    fromUserId: row.user_id ?? undefined,
    fromUsername: from?.username ?? from?.display_name ?? undefined,
    // Was `row.to_user_id` -- that column does not exist, so the "To" line
    // never rendered on any transaction.
    toUserId: row.receiver_id ?? undefined,
    toUsername: to?.username ?? to?.display_name ?? undefined,
    status: row.status ?? 'completed',
    createdAt: row.created_at ?? new Date().toISOString(),
    description: row.description ?? undefined,
    stripePaymentIntentId: row.stripe_payment_intent_id ?? undefined,
    payoutMethod: row.payout_method ?? undefined,
    platformFee:
      row.platform_fee != null && Number.isFinite(Number(row.platform_fee)) ? Number(row.platform_fee) : undefined,
  };
}

/** Statuses that represent a bounty an operator would consider "live". */
const ACTIVE_BOUNTY_STATUSES: AdminBountyStatus[] = ['open', 'in_progress'];

// Admin data client – all methods require an active admin session (enforced by Supabase RLS)
/**
 * Tell a user about an admin action through the one supported path,
 * send_system_notification (in-app notification row + push outbox row). An
 * admin JWT is allowed to send 'account_warning' / 'account_restricted' (see
 * 20261013120000_system_notification_caller_guard.sql) and, since
 * 20261211140200, 'account_restored'. Never throws: the
 * record the caller just wrote must not be reported as failed because the
 * notice was.
 */
/**
 * What the person is told when their account status changes. Suspensions and
 * bans don't expire: they last until an admin restores the account, and the
 * copy says so. Tested in __tests__/unit/admin-account-notices.test.ts.
 */
export function accountStatusNotice(status: 'active' | 'suspended' | 'banned'): { title: string; body: string } {
  // The admin's reason stays in admin_action_log, never in the notice: it can
  // be internal ("Suspected fraud ring #44").
  if (status === 'active') {
    return {
      title: 'Your account is active again',
      body: 'You can use Bounty again: post jobs, make offers and get paid as before. Please keep to our community guidelines.',
    };
  }
  if (status === 'banned') {
    return {
      title: 'Your account has been closed',
      body: 'Your Bounty account was closed for breaking our community guidelines. If you think this is a mistake, contact support from the sign-in screen.',
    };
  }
  return {
    title: 'Your account has been suspended',
    body: 'Your Bounty account was suspended for breaking our community guidelines. It stays suspended until our team reviews it. If you think this is a mistake, contact support from the sign-in screen.',
  };
}

async function sendAccountNotice(
  userId: string,
  type: 'account_warning' | 'account_restricted' | 'account_restored',
  notice: { title: string; body: string; data?: Record<string, unknown> }
): Promise<AdminNoticeResult> {
  try {
    const { error } = await supabase.rpc('send_system_notification', {
      p_user_id: userId,
      p_type: type,
      p_title: notice.title,
      p_body: notice.body,
      p_data: notice.data ?? null,
    });
    if (error) {
      console.error('[adminDataClient.sendAccountNotice]', type, error);
      return { notified: false, notifyError: error.message };
    }
    return { notified: true };
  } catch (err) {
    console.error('[adminDataClient.sendAccountNotice]', type, err);
    return {
      notified: false,
      notifyError: err instanceof Error ? err.message : 'The notification could not be sent.',
    };
  }
}

export const adminDataClient = {
  // Dashboard and Command Center numbers moved to the admin_overview() RPC
  // (lib/admin/adminOverviewClient.ts). The client-side counts that lived
  // here (fetchAdminMetrics, fetchEscrowVolume) were RLS-scoped to the
  // admin's own rows, ignored internal/test accounts and turned read errors
  // into 0 (Admin Operations Audit 2026-12-01: DATA-01/02/03, UX-06).

  // Fetch bounties with filtering, search and pagination.
  async fetchAdminBounties(filters?: AdminBountyFilters): Promise<AdminPage<AdminBounty>> {
    const { from, to, pageSize } = pageRange(filters);
    let query = supabase
      .from('bounties')
      .select(
        'id, title, description, amount, is_for_honor, location, category, created_at, updated_at, completed_at, deadline, status, poster_id, user_id, accepted_by, is_stale, stale_reason, username',
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters?.status && filters.status !== 'all') {
      query = query.eq('status', filters.status);
    }
    if (filters?.posterId) {
      query = query.eq('poster_id', filters.posterId);
    }
    if (filters?.hunterId) {
      query = query.eq('accepted_by', filters.hunterId);
    }
    if (filters?.staleOnly) {
      query = query.eq('is_stale', true);
    }

    const search = sanitizeSearchTerm(filters?.search);
    if (search) {
      query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%`);
    }

    const { data, error, count } = await query;
    if (error) throw new Error(error.message);

    const items = (data ?? []).map(mapBounty);
    await attachBountyPosterNames(items);
    const total = count ?? items.length;
    return { items, total, hasMore: from + pageSize < total };
  },

  // Fetch single bounty by ID
  /** Photos and files on one listing, for screens that don't load the row. */
  async fetchBountyAttachments(bountyId: string): Promise<ParsedBountyAttachments> {
    const { data, error } = await supabase
      .from('bounties')
      .select('attachments_json')
      .eq('id', bountyId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return parseBountyAttachments(data?.attachments_json);
  },

  async fetchAdminBountyById(id: string): Promise<AdminBounty | null> {
    const { data, error } = await supabase
      .from('bounties')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return null;

    const bounty = mapBounty(data);
    await attachBountyPosterNames([bounty]);
    return bounty;
  },

  /**
   * Counts of everything that hangs off a bounty, so the detail screen can
   * offer real cross-links ("3 requests", "1 dispute") instead of dead ends.
   * Individually fault-tolerant: a restricted or empty relation degrades to 0
   * rather than failing the whole detail screen.
   */
  async fetchBountyRelations(bountyId: string): Promise<AdminBountyRelations> {
    const count = async (table: string, apply?: (q: any) => any): Promise<number> => {
      try {
        let q = supabase.from(table).select('id', { count: 'exact', head: true }).eq('bounty_id', bountyId);
        if (apply) q = apply(q);
        const { count: c, error } = await q;
        if (error) throw error;
        return c ?? 0;
      } catch {
        return 0;
      }
    };

    const [requestCount, pendingRequestCount, transactionCount, completionSubmissionCount, disputeCount] =
      await Promise.all([
        count('bounty_requests'),
        count('bounty_requests', (q) => q.eq('status', 'pending')),
        count('wallet_transactions'),
        count('completion_submissions'),
        count('bounty_disputes'),
      ]);

    let openDisputeId: string | undefined;
    let conversationId: string | undefined;
    try {
      // The OPEN dispute (OPS-13): the newest one may already be resolved.
      const { data } = await supabase
        .from('bounty_disputes')
        .select('id')
        .eq('bounty_id', bountyId)
        .not('status', 'in', '(resolved_hunter_wins,resolved_poster_wins,resolved,closed,cancelled)')
        .order('created_at', { ascending: false })
        .limit(1);
      openDisputeId = (data as any[] | null)?.[0]?.id != null ? String((data as any[])[0].id) : undefined;
    } catch {
      /* relation unavailable — leave undefined */
    }
    try {
      const { data } = await supabase
        .from('conversations')
        .select('id')
        .eq('bounty_id', bountyId)
        .limit(1);
      conversationId = (data as any[] | null)?.[0]?.id ?? undefined;
    } catch {
      /* relation unavailable — leave undefined */
    }

    return {
      requestCount,
      pendingRequestCount,
      transactionCount,
      completionSubmissionCount,
      disputeCount,
      openDisputeId,
      conversationId,
    };
  },

  /**
   * Update a bounty's lifecycle status (admin override -- Archive, Cancel,
   * Mark completed, Reopen, etc.).
   *
   * Was the same shape of bug as removeBountyForViolation: a direct
   * `.from('bounties').update({ status }).eq('id', id)` gated only by the
   * ownership-only UPDATE policy, so it silently failed for any admin who
   * was not also the bounty's poster. Routed through admin_set_bounty_status()
   * instead -- a SECURITY DEFINER RPC that re-checks admin role server-side
   * and validates the transition itself (not just which button the UI
   * happened to render). See
   * 20260904020000_admin_bounty_status_authorization_fix.sql.
   */
  async updateBountyStatus(id: string, status: AdminBounty['status'], reason?: string): Promise<AdminBounty> {
    const { data, error } = await supabase.rpc('admin_set_bounty_status', {
      p_bounty_id: id,
      p_status: status,
      p_reason: reason ?? null,
    });

    if (error) {
      if (error.code === '42501') {
        throw new AdminModerationError('NOT_ADMIN', "You don't have permission to perform this action.");
      }
      if (error.code === 'P0002') {
        throw new AdminModerationError('BOUNTY_NOT_FOUND', 'This bounty no longer exists.');
      }
      // The server refuses to end, archive or reopen a bounty whose escrow is
      // still held (20261012120100): flipping the status would strand the
      // poster's money or close the job without paying the hunter.
      if (error.code === '55000') {
        throw new AdminModerationError(
          'ESCROW_UNSETTLED',
          "This bounty still holds money, so its status can't be changed here. Settle it first: approve the cancellation to refund the poster, or resolve the dispute to release or refund."
        );
      }
      console.error('[adminDataClient.updateBountyStatus]', error);
      throw new AdminModerationError('DATABASE_ERROR', "We couldn't update this bounty. Please try again.");
    }

    return mapBounty(data);
  },

  /**
   * Approve a pending cancellation request AND settle the escrow.
   *
   * Deliberately not `updateBountyStatus(id, 'cancelled')`. That RPC is a
   * lifecycle-only move by design -- it flips `bounties.status` and touches no
   * money -- which is correct for Archive/Cancel on an unfunded bounty but
   * wrong for granting a cancellation: the poster was debited into escrow when
   * they accepted a hunter, so approving the request has to give that money
   * back. Routing the approval here left the escrow row with no offsetting
   * refund and the `bounty_cancellations` row still `pending`, i.e. the
   * poster's money stranded in a bounty that was already dead.
   *
   * admin_approve_bounty_cancellation() does all three in one transaction:
   * refunds the full escrow to whoever funded it, resolves the cancellation
   * request, and cancels the bounty. It is idempotent -- a second call after a
   * partial failure finishes the settlement instead of double-crediting.
   * See 20260908010000_refund_escrow_on_cancellation_approval.sql.
   */
  async approveBountyCancellation(
    id: string,
    reason?: string
  ): Promise<{ refundApplied: boolean; refundAmount: number | null; transactionId: string | null }> {
    const { data, error } = await supabase.rpc('admin_approve_bounty_cancellation', {
      p_bounty_id: id,
      p_reason: reason ?? null,
    });

    if (error) {
      if (error.code === '42501') {
        throw new AdminModerationError('NOT_ADMIN', "You don't have permission to perform this action.");
      }
      if (error.code === 'P0002') {
        throw new AdminModerationError('BOUNTY_NOT_FOUND', 'This bounty no longer exists.');
      }
      // 23514 is update_balance() refusing to drive a balance negative. The
      // whole approval aborted, so nothing was half-settled.
      if (error.code === '23514') {
        throw new AdminModerationError(
          'DATABASE_ERROR',
          'The refund could not be applied. No changes were made.'
        );
      }
      console.error('[adminDataClient.approveBountyCancellation]', error);
      throw new AdminModerationError('DATABASE_ERROR', "We couldn't approve this cancellation. Please try again.");
    }

    // RETURNS TABLE arrives as a single-row array.
    const row = (Array.isArray(data) ? data[0] : data) as
      | { refund_applied?: boolean; refund_amount?: number | string | null; refund_transaction_id?: string | null }
      | null
      | undefined;

    const rawAmount = row?.refund_amount;
    return {
      refundApplied: !!row?.refund_applied,
      refundAmount: rawAmount == null ? null : Number(rawAmount),
      transactionId: row?.refund_transaction_id ?? null,
    };
  },

  /**
   * Remove a bounty for a community guidelines violation.
   *
   * Was a direct `.from('bounties').update({ status: 'archived' }).eq('id', id)`
   * gated only by RLS -- and the only UPDATE policy on `bounties` is "the
   * poster can update their own bounty" (auth.uid() = poster_id). For any
   * admin who was not also the bounty's poster, RLS silently dropped the row,
   * PostgREST returned zero rows with no error, and `.maybeSingle()` saw
   * `data: null` -- surfaced as "not found or no permission" even though the
   * bounty existed and the caller genuinely was an admin. Routed through
   * admin_moderation_transition() instead: a SECURITY DEFINER RPC that
   * re-checks admin role server-side (not RLS ownership) and is the
   * established, audited path every other moderation action already uses.
   */
  async removeBountyForViolation(
    id: string,
    reason: string,
    notes?: string
  ): Promise<RemoveBountyResult> {
    const { data, error } = await supabase.rpc('admin_moderation_transition', {
      p_bounty_id: id,
      p_new_state: 'removed',
      p_reason: reason,
      p_notes: notes ?? null,
    });

    if (error) {
      if (error.code === '42501') {
        throw new AdminModerationError('NOT_ADMIN', "You don't have permission to perform this action.");
      }
      if (error.code === 'P0002') {
        throw new AdminModerationError('BOUNTY_NOT_FOUND', 'This bounty no longer exists.');
      }
      // Illegal transition, connection failure, etc. -- log the technical
      // detail for debugging and surface a safe, generic message. The raw
      // Postgres/RLS error text never reaches the admin UI.
      console.error('[adminDataClient.removeBountyForViolation]', error);
      throw new AdminModerationError('DATABASE_ERROR', "We couldn't remove this bounty. Please try again.");
    }

    const result = (data ?? {}) as { idempotent?: boolean; bounty_status?: string };
    return {
      status: result.idempotent === true ? 'already_removed' : 'removed',
      bountyStatus: (result.bounty_status ?? 'archived') as AdminBountyStatus,
    };
  },

  // Fetch users with filtering, search and pagination.
  // Goes through the admin-profiles Edge Function (service-role-backed,
  // admin-JWT-gated) rather than querying `profiles` directly with the
  // anon-key client -- see docs/withdrawals/08-profiles-rls-migration-strategy.md.
  async fetchAdminUsers(filters?: AdminUserFilters): Promise<AdminPage<AdminUserSummary>> {
    const { from, pageSize } = pageRange(filters);
    const { data, error } = await supabase.functions.invoke('admin-profiles', {
      body: {
        action: 'list',
        status: filters?.status,
        verificationStatus: filters?.verificationStatus,
        search: sanitizeSearchTerm(filters?.search) || undefined,
        page: filters?.page ?? 0,
        pageSize,
      },
    });
    if (error) throw new Error(error.message);
    if (data?.error) throw new Error(data.error);

    const items = ((data?.users ?? []) as any[]).map(mapUser);
    const total = toNumber(data?.total) || items.length;
    return { items, total, hasMore: from + pageSize < total };
  },

  // Fetch single user by ID (same admin-profiles Edge Function path).
  async fetchAdminUserById(id: string): Promise<AdminUserSummary | null> {
    const { data, error } = await supabase.functions.invoke('admin-profiles', {
      body: { action: 'getById', id },
    });
    if (error) throw new Error(error.message);
    if (data?.error) throw new Error(data.error);
    return data?.user ? mapUser(data.user) : null;
  },

  // Update user account status (suspend/ban/restore).
  // Was a direct anon-key `.update({ status })` -- `profiles` has no `status`
  // column (the real one is `account_status`) and every UPDATE policy on
  // profiles is `auth.uid() = id`, so this failed for a different admin's
  // target user regardless. Now routed through the service-role
  // admin-profiles function, matching every other admin-panel write path.
  //
  // Suspend and ban also tell the user (COM-01): before this, the status
  // changed and the person found out only by being locked out. The status
  // change is the source of truth; if the notice fails the status still
  // stands and the result says `notified: false` so the UI does not claim
  // otherwise. Restoring ('active') sends 'account_restored' (allowed since
  // 20261211140200). Each notice carries data.noticeRef = the
  // admin_action_log row id, so the user page can show whether it arrived.
  async updateUserStatus(
    id: string,
    status: AdminUserSummary['status'],
    reason: string
  ): Promise<AdminNoticeResult> {
    const { data, error } = await supabase.functions.invoke('admin-profiles', {
      body: { action: 'updateStatus', id, status, reason },
    });
    if (error) throw new Error(error.message);
    if (data?.error) throw new Error(data.error);
    return sendAccountNotice(id, status === 'active' ? 'account_restored' : 'account_restricted', {
      ...accountStatusNotice(status),
      data: {
        accountStatus: status,
        ...(typeof data?.actionLogId === 'string' ? { noticeRef: data.actionLogId } : {}),
      },
    });
  },

  // How many people are still waiting in the legacy manual ID-review queue
  // (UX-01). admin_assert_role() gates the RPC server-side. Throws on any
  // failure: the caller must show "couldn't check", never 0.
  async fetchLegacyIdQueueSummary(): Promise<LegacyIdQueueSummary> {
    const { data, error } = await supabase.rpc('admin_legacy_id_queue_summary');
    if (error) throw new Error(error.message);
    return parseLegacyIdQueueSummary(data);
  },

  // Reject one legacy ID submission. One transaction server-side: marks it
  // rejected + reviewed, writes the audit row and sends the user a notice that
  // points to the in-app ID check -- or does none of it. `idempotent: true`
  // means it was already rejected and nothing was sent again.
  async rejectLegacyIdSubmission(userId: string, notes?: string): Promise<{ idempotent: boolean }> {
    const { data, error } = await supabase.rpc('admin_reject_legacy_id_submission', {
      p_user_id: userId,
      p_notes: notes?.trim() ? notes.trim() : null,
    });
    if (error) {
      if (error.code === '42501') throw new Error("You don't have permission to do this.");
      if (error.code === '55000') {
        throw new Error('This is no longer a pending legacy submission. Refresh the queue.');
      }
      console.error('[adminDataClient.rejectLegacyIdSubmission]', error);
      throw new Error("We couldn't reject this submission. Please try again.");
    }
    return { idempotent: (data as { idempotent?: boolean } | null)?.idempotent === true };
  },

  // Grant or revoke a user's `admin` role. `role: 'admin'` grants; `role:
  // 'user'` revokes. The role claim lives in the GoTrue user's app_metadata
  // (what every admin RLS policy and admin-* function checks), so this routes
  // through the service-role admin-profiles function -- the client cannot
  // touch auth.users. The target must re-authenticate for the new claim to
  // take effect. Every change is audited in admin_action_log (reason required).
  async updateUserRole(id: string, role: 'admin' | 'user', reason: string): Promise<void> {
    const { data, error } = await supabase.functions.invoke('admin-profiles', {
      body: { action: 'updateRole', id, role, reason },
    });
    if (error) throw new Error(error.message);
    if (data?.error) throw new Error(data.error);
  },

  // Send a guideline warning to a user
  //
  // Two writes: the admin_warnings record, then the user's notice
  // (send_system_notification 'account_warning'). Throws only if the record
  // fails. Returns `notified: false` when the record exists but the notice
  // did not go out -- 11 warnings were once recorded with 0 notices because
  // nothing ever sent one, while the screen said "Warning sent".
  async sendWarning(params: SendWarningParams): Promise<AdminNoticeResult> {
    const { data: sessionData } = await supabase.auth.getSession();
    const session = sessionData?.session;
    const adminId = session?.user?.id;
    if (!adminId) throw new Error('Not authenticated');

    // Admin role lives in the JWT's app_metadata claim, not profiles.role --
    // profiles.role is NULL for every row in prod, so a check against it
    // (the previous implementation) rejected every real admin. The
    // authoritative check is the admin_warnings RLS policy, which verifies
    // the same claim server-side; this is a fast client-side fail for a
    // clearer error message before the round trip.
    const role = (session?.user?.app_metadata as { role?: string } | undefined)?.role;
    if (role !== 'admin') {
      throw new Error('Insufficient privileges: admin access required');
    }
    const { data: warning, error: insertError } = await supabase
      .from('admin_warnings')
      .insert({
        admin_id: adminId,
        user_id: params.userId,
        bounty_id: params.bountyId ?? null,
        violation_type: params.violationType,
        message: params.message,
      })
      .select()
      .single();

    if (insertError) throw new Error(insertError.message);

    return sendAccountNotice(params.userId, 'account_warning', {
      title: 'A warning about your account',
      body: params.message,
      data: {
        violationType: params.violationType,
        // Ties the notice to its warning, so the user page can show whether
        // it was delivered (admin_user_overview, 20261211140000).
        ...(warning && (warning as { id?: string }).id ? { warningId: (warning as { id: string }).id } : {}),
        ...(params.bountyId ? { bountyId: params.bountyId } : {}),
      },
    });
  },

  // Revoke a warning (SEC-07). Warnings are append-only: they can't be edited
  // or deleted, only revoked once with a reason, which admin_revoke_warning
  // (20261211150500) records with the admin's id and writes to the Audit Log.
  // The person is not sent anything.
  async revokeWarning(warningId: string, reason: string): Promise<{ alreadyRevoked: boolean }> {
    const trimmed = reason.trim();
    if (!trimmed) throw new Error('Say why the warning is revoked');
    const { data, error } = await supabase.rpc('admin_revoke_warning', {
      p_warning_id: warningId,
      p_reason: trimmed,
    });
    if (error) throw new Error(error.message);
    return { alreadyRevoked: (data as { already_revoked?: boolean } | null)?.already_revoked === true };
  },

  // Remove a block between two people (SEC-07). Needs a reason;
  // admin_remove_block (20261211150400) logs it. `removed: false` means the
  // block was already gone and nothing was written.
  async removeBlock(blockerId: string, blockedId: string, reason: string): Promise<{ removed: boolean }> {
    const trimmed = reason.trim();
    if (!trimmed) throw new Error('Say why the block is removed');
    const { data, error } = await supabase.rpc('admin_remove_block', {
      p_blocker_id: blockerId,
      p_blocked_id: blockedId,
      p_reason: trimmed,
    });
    if (error) throw new Error(error.message);
    return { removed: (data as { removed?: boolean } | null)?.removed === true };
  },

  // Fetch transactions (read-only) with filtering, search and pagination.
  async fetchAdminTransactions(
    filters?: AdminTransactionFilters
  ): Promise<AdminPage<AdminTransaction>> {
    const { from, to, pageSize } = pageRange(filters);
    let query = supabase
      .from('wallet_transactions')
      .select(
        // platform_fee: what a release took (FIN-08), shown on the row.
        'id, type, amount, bounty_id, description, status, created_at, user_id, receiver_id, stripe_payment_intent_id, payout_method, platform_fee:metadata->>platform_fee',
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters?.type && filters.type !== 'all') {
      query = query.eq('type', filters.type);
    }
    if (filters?.status && filters.status !== 'all') {
      query = query.eq('status', filters.status);
    }
    if (filters?.bountyId) {
      query = query.eq('bounty_id', filters.bountyId);
    }
    if (filters?.userId) {
      query = query.or(`user_id.eq.${filters.userId},receiver_id.eq.${filters.userId}`);
    }

    const search = sanitizeSearchTerm(filters?.search);
    if (search) {
      query = query.or(
        `description.ilike.%${search}%,stripe_payment_intent_id.ilike.%${search}%`
      );
    }

    const { data, error, count } = await query;
    if (error) throw new Error(error.message);

    const items = (data ?? []).map(mapTransaction);
    await attachTransactionLabels(items);
    const total = count ?? items.length;
    return { items, total, hasMore: from + pageSize < total };
  },

  /**
   * Hunter applications for one bounty.
   *
   * `bounty_requests` holds 237 rows in production and had no admin surface at
   * all: an operator investigating "why did this bounty go to that hunter"
   * had no way to see who else applied.
   */
  async fetchBountyRequests(bountyId: string): Promise<AdminBountyRequest[]> {
    const { data, error } = await supabase
      .from('bounty_requests')
      .select('id, bounty_id, hunter_id, poster_id, status, message, created_at, accepted_at, rejected_at')
      .eq('bounty_id', bountyId)
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) throw new Error(error.message);

    const rows = (data ?? []) as any[];
    const names = await lookupUsernames(
      [...new Set(rows.map((r) => r.hunter_id).filter(Boolean))] as string[]
    );

    return rows.map((row) => ({
      id: row.id,
      bountyId: row.bounty_id,
      hunterId: row.hunter_id ?? undefined,
      hunterUsername: row.hunter_id ? names?.get(row.hunter_id) : undefined,
      namesUnavailable: names === null,
      posterId: row.poster_id ?? undefined,
      status: row.status ?? 'pending',
      message: row.message ?? undefined,
      createdAt: row.created_at ?? new Date().toISOString(),
      acceptedAt: row.accepted_at ?? undefined,
      rejectedAt: row.rejected_at ?? undefined,
    }));
  },

  /**
   * Completion submissions (proof of work) for one bounty. Read-only: the
   * accept/reject decision belongs to the poster and runs through the
   * `completion` Edge Function, which enforces the escrow-release rules. The
   * console surfaces the evidence so an operator can adjudicate a dispute; it
   * deliberately does not offer a shortcut around that flow.
   */
  async fetchBountyCompletions(bountyId: string): Promise<AdminCompletionSubmission[]> {
    const { data, error } = await supabase
      .from('completion_submissions')
      .select(
        'id, bounty_id, hunter_id, message, proof_items, status, poster_feedback, revision_count, submitted_at, reviewed_at, created_at'
      )
      .eq('bounty_id', bountyId)
      .order('submitted_at', { ascending: false })
      .limit(50);

    if (error) throw new Error(error.message);

    const rows = (data ?? []) as any[];
    const names = await lookupUsernames(
      [...new Set(rows.map((r) => r.hunter_id).filter(Boolean))] as string[]
    );

    return rows.map((row) => ({
      id: row.id,
      bountyId: row.bounty_id,
      hunterId: row.hunter_id ?? undefined,
      hunterUsername: row.hunter_id ? names?.get(row.hunter_id) : undefined,
      namesUnavailable: names === null,
      message: row.message ?? undefined,
      proofItems: normalizeProofItems(row.proof_items),
      status: row.status ?? 'pending',
      posterFeedback: row.poster_feedback ?? undefined,
      revisionCount: toNumber(row.revision_count),
      submittedAt: row.submitted_at ?? row.created_at ?? new Date().toISOString(),
      reviewedAt: row.reviewed_at ?? undefined,
    }));
  },

  /** Bounty counts by status for one user, used by the user-detail cross-links. */
  async fetchUserBountyBreakdown(
    userId: string
  ): Promise<{ posted: number; hunting: number; activeAsPoster: number }> {
    const count = async (apply: (q: any) => any): Promise<number> => {
      try {
        const { count: c, error } = await apply(
          supabase.from('bounties').select('id', { count: 'exact', head: true })
        );
        if (error) throw error;
        return c ?? 0;
      } catch {
        return 0;
      }
    };
    const [posted, hunting, activeAsPoster] = await Promise.all([
      count((q) => q.eq('poster_id', userId)),
      count((q) => q.eq('accepted_by', userId)),
      count((q) => q.eq('poster_id', userId).in('status', ACTIVE_BOUNTY_STATUSES)),
    ]);
    return { posted, hunting, activeAsPoster };
  },
};

/**
 * Resolve poster/hunter usernames for a page of bounties in a single round
 * trip. Kept out of the main select because `bounties` has no FK-backed
 * PostgREST embed to `profiles` for `accepted_by`, so an embedded select would
 * fail rather than return partial data.
 */
async function attachBountyPosterNames(items: AdminBounty[]): Promise<void> {
  const ids = new Set<string>();
  for (const b of items) {
    if (b.user_id) ids.add(b.user_id);
    if (b.acceptedBy) ids.add(b.acceptedBy);
  }
  if (ids.size === 0) return;

  const names = await lookupUsernames([...ids]);
  for (const b of items) {
    b.namesUnavailable = names === null;
    b.posterUsername = b.posterUsername ?? (b.user_id ? names?.get(b.user_id) : undefined);
    b.acceptedUsername = b.acceptedBy ? names?.get(b.acceptedBy) : undefined;
  }
}

/** Resolve counterparty usernames and bounty titles for a page of transactions. */
async function attachTransactionLabels(items: AdminTransaction[]): Promise<void> {
  const userIds = new Set<string>();
  const bountyIds = new Set<string>();
  for (const t of items) {
    if (t.fromUserId) userIds.add(t.fromUserId);
    if (t.toUserId) userIds.add(t.toUserId);
    if (t.bountyId) bountyIds.add(t.bountyId);
  }

  const [names, titles] = await Promise.all([
    lookupUsernames([...userIds]),
    bountyIds.size ? lookupBountyTitles([...bountyIds]) : Promise.resolve(new Map<string, string>()),
  ]);

  for (const t of items) {
    t.fromUsername = t.fromUserId ? names?.get(t.fromUserId) : undefined;
    t.toUsername = t.toUserId ? names?.get(t.toUserId) : undefined;
    t.bountyTitle = t.bountyId ? titles.get(t.bountyId) : undefined;
  }
}

/**
 * Usernames for a set of ids, from `public_profiles`. `profiles` only lets a
 * user read their own row, so reading it here resolved no name but the admin's.
 *
 * Returns null when the read failed, so a screen can say it couldn't check
 * names instead of showing ids as if those people had none. The list itself
 * still renders.
 */
async function lookupUsernames(ids: string[]): Promise<Map<string, string> | null> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  try {
    const { data, error } = await supabase
      .from('public_profiles')
      .select('id, username, display_name')
      .in('id', ids);
    if (error) throw error;
    for (const row of (data ?? []) as any[]) {
      const label = row.username ?? row.display_name;
      if (label) map.set(row.id, label);
    }
  } catch (err) {
    console.error('[adminDataClient.lookupUsernames]', err);
    return null;
  }
  return map;
}

async function lookupBountyTitles(ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const { data, error } = await supabase.from('bounties').select('id, title').in('id', ids);
    if (error) throw error;
    for (const row of (data ?? []) as any[]) {
      if (row.title) map.set(row.id, row.title);
    }
  } catch {
    /* leave ids unresolved */
  }
  return map;
}

// Exported for unit tests: these are the pure mapping/sanitizing helpers that
// the column-mapping regressions above lived in.
export const __adminDataClientInternals = {
  mapBounty,
  mapUser,
  mapTransaction,
  sanitizeSearchTerm,
  pageRange,
};
