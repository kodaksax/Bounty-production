// Supabase Edge Function: admin-profiles
//
// Service-role-backed read path for the admin panel's user list/detail
// screens. Closes the gap identified in
// docs/withdrawals/08-profiles-rls-migration-strategy.md: `adminDataClient.ts`
// previously queried `profiles` directly via the anon-key client
// (`select('*')`), which meant the admin panel's full-column access to every
// user's row depended entirely on the broad `profiles_select_authenticated
// USING (true)` RLS policy staying wide open. This function lets that policy
// (and the column grants it sits behind) be tightened later without breaking
// the admin panel, since admin access now goes through an explicit
// service-role path instead. Same auth pattern as admin-withdrawals /
// admin-review-id / admin-verifications-list (JWT `app_metadata.role` check).
//
// POST body: { action: 'list' | 'getById' | 'updateStatus' | 'updateRole' | 'payoutReadiness'
//              | 'listAccountStatusLog', id?, status?, role?, verificationStatus?, reason? }

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import Stripe from 'npm:stripe@14';
import { requireAdmin } from '../_shared/admin-auth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/**
 * Attach real per-user activity/financial aggregates to a page of profile rows.
 *
 * The admin console shows five counters per user (bounties posted / accepted /
 * completed, total spent, total earned). They used to be read off the profile
 * row itself, but `profiles` has no such columns -- so every one of them
 * rendered as 0 for every user. They are aggregated by the
 * `public.admin_user_stats(uuid[])` SECURITY DEFINER function instead (see
 * 20260826120000_add_admin_user_stats.sql), for at most one page of ids.
 *
 * If the RPC is unavailable -- e.g. the migration has not been applied to this
 * environment yet -- the rows come back WITHOUT a `__stats` key. The client
 * mapper treats a missing `__stats` as "not loaded" and the UI shows an em
 * dash. That is deliberate: an unavailable aggregate must not silently
 * reintroduce the fabricated zeros this replaced.
 */
async function attachStats(
  supabase: SupabaseClient,
  rows: Record<string, unknown>[]
): Promise<Record<string, unknown>[]> {
  if (rows.length === 0) return rows;

  const ids = rows.map((r) => r.id).filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return rows;

  const { data, error } = await supabase.rpc('admin_user_stats', { p_user_ids: ids });
  if (error) {
    console.error('[admin-profiles] admin_user_stats unavailable; returning rows without stats', {
      error: error.message,
    });
    return rows;
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const stat of (data ?? []) as Record<string, unknown>[]) {
    byId.set(String(stat.user_id), {
      bountiesPosted: Number(stat.bounties_posted ?? 0),
      bountiesAccepted: Number(stat.bounties_accepted ?? 0),
      bountiesCompleted: Number(stat.bounties_completed ?? 0),
      totalSpent: Number(stat.total_spent ?? 0),
      // Null means there was nothing to add up. It must not become 0.
      totalEarned: stat.total_earned == null ? null : Number(stat.total_earned),
    });
  }

  return rows.map((row) => ({
    ...row,
    // A user with no activity still gets a zeroed stats object here -- that is
    // a real measured zero, unlike the old defaulted one.
    __stats: byId.get(String(row.id)) ?? {
      bountiesPosted: 0,
      bountiesAccepted: 0,
      bountiesCompleted: 0,
      totalSpent: 0,
      totalEarned: null,
    },
  }));
}

/** GoTrue has no permanent ban; ~100 years is the conventional stand-in. */
const BAN_DURATION = '876000h';

type AuthStatusEffect = {
  /** 'set' on ban, 'cleared' on suspend/restore, null if it was not reached. */
  ban: 'set' | 'cleared' | null;
  /** Sessions ended (suspend/ban), 0 on restore, null if not reached. */
  sessionsRevoked: number | null;
  error?: string;
};

/**
 * SEC-02: make suspend and ban real at the auth level, not only in
 * profiles.account_status.
 *
 *   banned    -> auth.users.banned_until set (refresh and sign-in refused),
 *                every session ended.
 *   suspended -> any auth ban cleared, every session ended. On next sign-in
 *                the app shows the suspended screen (RLS blocks writes).
 *   active    -> any auth ban cleared.
 *
 * Idempotent: repeating the same status re-applies the same state.
 */
async function applyAccountStatusToAuth(
  supabase: SupabaseClient,
  userId: string,
  status: 'active' | 'suspended' | 'banned'
): Promise<AuthStatusEffect> {
  const result: AuthStatusEffect = { ban: null, sessionsRevoked: null };

  const { error: banError } = await supabase.auth.admin.updateUserById(userId, {
    ban_duration: status === 'banned' ? BAN_DURATION : 'none',
  });
  if (banError) {
    return { ...result, error: `auth ban update failed: ${banError.message}` };
  }
  result.ban = status === 'banned' ? 'set' : 'cleared';

  if (status === 'active') {
    result.sessionsRevoked = 0;
    return result;
  }

  const { data: revoked, error: revokeError } = await supabase.rpc('fn_revoke_user_sessions', {
    p_user_id: userId,
  });
  if (revokeError) {
    return { ...result, error: `session revoke failed: ${revokeError.message}` };
  }
  result.sessionsRevoked = Number(revoked ?? 0);
  return result;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Authenticate caller and verify admin role. One shared check that matches
  // public.is_admin() exactly (live record, not banned, aal2 when required).
  const adminAuth = await requireAdmin(supabase, req.headers.get('Authorization'));
  if (!adminAuth.ok) {
    return jsonResponse(adminAuth.body, adminAuth.status);
  }
  const adminUser = adminAuth.user;

  let body: {
    action?: string;
    id?: string;
    status?: string;
    role?: string;
    verificationStatus?: string;
    reason?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const { action } = body;

  // ─── list ───────────────────────────────────────────────────────────────
  // Mirrors the query previously built client-side in
  // adminDataClient.fetchAdminUsers() -- same filters, same ordering. Full
  // column access is fine here: this is service_role, gated by the admin
  // check above, not the client-facing RLS policy.
  if (action === 'list') {
    // Paginated. This used to return every profile row on every load with no
    // range at all; at 343 profiles that was merely wasteful, but it has no
    // ceiling and the admin list is the screen most likely to be opened as the
    // marketplace grows.
    const pageSize = Math.max(1, Math.min(Number(body.pageSize) || 25, 200));
    const page = Math.max(0, Number(body.page) || 0);
    const from = page * pageSize;

    let query = supabase
      .from('profiles')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, from + pageSize - 1);

    // NOTE: was `.eq('status', ...)` -- profiles has never had a `status`
    // column (verified via information_schema), so selecting any status
    // filter chip in the admin panel silently errored out the whole list.
    // account_status is the real column, added alongside updateStatus below.
    if (body.status && body.status !== 'all') {
      query = query.eq('account_status', body.status);
    }
    if (body.verificationStatus && body.verificationStatus !== 'all') {
      // `verification_status` is 'pending' for every profile; this is the
      // column the ID check and manual review actually write.
      query = query.eq('id_verification_status', body.verificationStatus);
    }

    // Free-text search across the three fields an operator actually has to
    // hand when someone contacts support: username, display name, email.
    // Structural PostgREST characters are stripped so a stray comma or paren
    // cannot break out of the or() group.
    const search = typeof body.search === 'string'
      ? body.search.trim().replace(/[(),*%\\]/g, ' ').replace(/\s+/g, ' ').slice(0, 120).trim()
      : '';
    if (search) {
      query = query.or(
        `username.ilike.%${search}%,display_name.ilike.%${search}%,email.ilike.%${search}%`
      );
    }

    const { data, error, count } = await query;
    if (error) {
      console.error('[admin-profiles] list failed', { error });
      return jsonResponse({ error: 'Failed to fetch users' }, 500);
    }

    const users = await attachStats(supabase, data ?? []);
    return jsonResponse({ users, total: count ?? users.length, page, pageSize });
  }

  // ─── getById ────────────────────────────────────────────────────────────
  if (action === 'getById') {
    const { id } = body;
    if (!id || typeof id !== 'string') {
      return jsonResponse({ error: 'id is required' }, 400);
    }
    const { data, error } = await supabase.from('profiles').select('*').eq('id', id).maybeSingle();
    if (error) {
      console.error('[admin-profiles] getById failed', { id, error });
      return jsonResponse({ error: 'Failed to fetch user' }, 500);
    }
    if (!data) {
      return jsonResponse({ user: null });
    }
    const [withStats] = await attachStats(supabase, [data]);
    return jsonResponse({ user: withStats });
  }

  // ─── updateStatus ───────────────────────────────────────────────────────
  // Admin suspend/ban/restore. Service-role write so it works regardless of
  // the caller's own RLS/column grants -- every UPDATE policy on profiles is
  // `auth.uid() = id`, which would otherwise reject an admin updating someone
  // else's row entirely, independent of whether the target column exists.
  //
  // Now fully enforced app-wide (RLS + SECURITY DEFINER RPCs + client-side
  // sign-in gate) -- see 20260726000000_enforce_account_status.sql -- and
  // every change is written to admin_action_log for audit purposes (a
  // `reason` is required for exactly that purpose). Since SEC-02 (audit
  // 2026-12-01) the change also reaches auth: ban sets banned_until, suspend
  // and ban end every session, restore clears the ban. See
  // applyAccountStatusToAuth above.
  if (action === 'updateStatus') {
    const { id, status, reason } = body;
    if (!id) {
      return jsonResponse({ error: 'id is required' }, 400);
    }
    if (status !== 'active' && status !== 'suspended' && status !== 'banned') {
      return jsonResponse({ error: "status must be one of 'active', 'suspended', 'banned'" }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }
    if (id.toLowerCase() === adminUser.id.toLowerCase()) {
      // Mirrors updateRole: an admin restoring their own suspended account
      // (or suspending it by mistake) is exactly the case a second admin
      // should handle.
      return jsonResponse({ error: 'You cannot change your own account status' }, 400);
    }

    const { data: existing, error: existingError } = await supabase
      .from('profiles')
      .select('account_status')
      .eq('id', id)
      .single();
    if (existingError) {
      console.error('[admin-profiles] updateStatus: failed to read current status', { id, error: existingError });
      return jsonResponse({ error: 'Failed to fetch user' }, 500);
    }
    const oldStatus = existing?.account_status ?? null;

    const { data, error } = await supabase
      .from('profiles')
      .update({ account_status: status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, account_status')
      .single();

    if (error) {
      console.error('[admin-profiles] updateStatus failed', { id, status, error });
      await supabase.from('admin_action_log').insert({
        admin_user_id: adminUser.id,
        action_type: 'account_status_change',
        target_user_id: id,
        reason: reason.trim(),
        result: 'failure',
        metadata: { old_status: oldStatus, new_status: status, error: error.message },
      });
      return jsonResponse({ error: 'Failed to update user status' }, 500);
    }

    const auth = await applyAccountStatusToAuth(supabase, id, status);

    // The log row's id goes back to the console, which puts it on the
    // person's notice (data.noticeRef) so the user page can show whether that
    // notice was delivered (admin_user_overview, 20261211140000).
    const { data: logRow, error: logError } = await supabase
      .from('admin_action_log')
      .insert({
        admin_user_id: adminUser.id,
        action_type: 'account_status_change',
        target_user_id: id,
        reason: reason.trim(),
        result: 'success',
        metadata: {
          old_status: oldStatus,
          new_status: status,
          auth_ban: auth.ban,
          sessions_revoked: auth.sessionsRevoked,
          ...(auth.error ? { auth_error: auth.error } : {}),
        },
      })
      .select('id')
      .maybeSingle();
    const actionLogId = (logRow as { id?: string } | null)?.id ?? null;
    if (logError) {
      // Non-blocking: the status change already succeeded. Log loudly so
      // a missing audit row doesn't go unnoticed.
      console.error('[admin-profiles] updateStatus: audit log insert failed', { id, status, error: logError });
    }

    if (auth.error) {
      // The status is saved (and enforced by RLS and the app's status gate),
      // but the auth-level ban or sign-out did not happen. Repeating the same
      // change is safe and re-applies both.
      console.error('[admin-profiles] updateStatus: auth enforcement failed', { id, status, error: auth.error });
      return jsonResponse(
        {
          error: 'Status saved, but signing the user out did not finish. Try the same change again.',
          id: data.id,
          status: data.account_status,
          auth,
          actionLogId,
        },
        502
      );
    }

    console.log('[admin-profiles] account status updated', { targetUserId: id, status, adminUserId: adminUser.id, auth });
    return jsonResponse({ id: data.id, status: data.account_status, auth, actionLogId });
  }

  // ─── payoutReadiness ────────────────────────────────────────────────────
  // Whether this person can be paid out, read live from Stripe (the profile's
  // stripe_connect_* flags are a cache that drifts). Read-only: one
  // accounts.retrieve, nothing written to Stripe or the database. Returns
  // { state: 'no_account' } when there is no connected account, and
  // { state: 'unavailable', error } when Stripe can't be read, so the page
  // says "couldn't check Stripe" instead of guessing.
  if (action === 'payoutReadiness') {
    const { id } = body;
    if (!id || typeof id !== 'string') {
      return jsonResponse({ error: 'id is required' }, 400);
    }
    const { data: prof, error: profError } = await supabase
      .from('profiles')
      .select('stripe_connect_account_id, stripe_connect_payouts_enabled, payouts_enabled')
      .eq('id', id)
      .maybeSingle();
    if (profError) {
      console.error('[admin-profiles] payoutReadiness: profile read failed', { id, error: profError });
      return jsonResponse({ error: 'Failed to fetch user' }, 500);
    }
    const accountId = (prof as { stripe_connect_account_id?: string | null } | null)?.stripe_connect_account_id ?? null;
    const cached =
      (prof as { stripe_connect_payouts_enabled?: boolean | null; payouts_enabled?: boolean | null } | null)
        ?.stripe_connect_payouts_enabled ??
      (prof as { payouts_enabled?: boolean | null } | null)?.payouts_enabled ??
      null;
    if (!accountId) {
      return jsonResponse({ state: 'no_account', cachedPayoutsEnabled: cached });
    }
    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) {
      return jsonResponse({ state: 'unavailable', error: 'Stripe is not configured here', cachedPayoutsEnabled: cached });
    }
    try {
      const stripe = new Stripe(stripeKey, { apiVersion: '2023-10-16', httpClient: Stripe.createFetchHttpClient() });
      const account = await stripe.accounts.retrieve(accountId);
      const req = account.requirements;
      const banks = (account.external_accounts?.data ?? []).length;
      const ready = account.payouts_enabled === true && (req?.currently_due ?? []).length === 0 && !req?.disabled_reason;
      return jsonResponse({
        state: ready ? 'ready' : 'not_ready',
        accountId: account.id,
        payoutsEnabled: account.payouts_enabled === true,
        chargesEnabled: account.charges_enabled === true,
        detailsSubmitted: account.details_submitted === true,
        currentlyDue: req?.currently_due ?? [],
        pastDue: req?.past_due ?? [],
        pendingVerification: req?.pending_verification ?? [],
        disabledReason: req?.disabled_reason ?? null,
        bankAccounts: banks,
        cachedPayoutsEnabled: cached,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[admin-profiles] payoutReadiness: Stripe read failed', { id, accountId, message });
      return jsonResponse({ state: 'unavailable', error: message.slice(0, 200), accountId, cachedPayoutsEnabled: cached });
    }
  }

  // ─── updateRole ─────────────────────────────────────────────────────────
  // Grant or revoke the `admin` role. The role that every admin RLS policy
  // and every admin-* Edge Function checks lives in the GoTrue user's
  // app_metadata (auth.jwt() -> app_metadata ->> 'role') -- NOT profiles.role,
  // which is dead and always NULL in prod. Service-role
  // auth.admin.updateUserById is the only supported write path for it.
  //
  //   role: 'admin' -> grants;  role: 'user' -> revokes (clears the claim).
  //
  // The caller cannot change their own role: that removes the only in-band
  // way to accidentally self-lock-out (or re-escalate a deliberately
  // downgraded session). Every change is written to admin_action_log with a
  // required `reason`, exactly like updateStatus.
  if (action === 'updateRole') {
    const { id, role, reason } = body;
    if (!id || typeof id !== 'string') {
      return jsonResponse({ error: 'id is required' }, 400);
    }
    if (role !== 'admin' && role !== 'user') {
      return jsonResponse({ error: "role must be one of 'admin', 'user'" }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }
    if (id.toLowerCase() === adminUser.id.toLowerCase()) {
      return jsonResponse({ error: 'You cannot change your own role' }, 400);
    }

    const { data: target, error: targetError } = await supabase.auth.admin.getUserById(id);
    if (targetError || !target?.user) {
      console.error('[admin-profiles] updateRole: target user not found', { id, error: targetError });
      return jsonResponse({ error: 'User not found' }, 404);
    }

    const oldRole = (target.user.app_metadata?.role as string | undefined) ?? null;
    // GoTrue shallow-merges app_metadata on update and drops keys set to null,
    // so provider/providers and anything else on the record are preserved.
    const newRole = role === 'admin' ? 'admin' : null;

    const { error: updateError } = await supabase.auth.admin.updateUserById(id, {
      app_metadata: { role: newRole },
    });

    if (updateError) {
      console.error('[admin-profiles] updateRole failed', { id, role, error: updateError });
      await supabase.from('admin_action_log').insert({
        admin_user_id: adminUser.id,
        action_type: 'role_change',
        target_user_id: id,
        reason: reason.trim(),
        result: 'failure',
        metadata: { old_role: oldRole, new_role: newRole, error: updateError.message },
      });
      return jsonResponse({ error: 'Failed to update user role' }, 500);
    }

    const { error: logError } = await supabase.from('admin_action_log').insert({
      admin_user_id: adminUser.id,
      action_type: 'role_change',
      target_user_id: id,
      reason: reason.trim(),
      result: 'success',
      metadata: { old_role: oldRole, new_role: newRole },
    });
    if (logError) {
      // Non-blocking: the role change already succeeded. Log loudly so a
      // missing audit row doesn't go unnoticed.
      console.error('[admin-profiles] updateRole: audit log insert failed', { id, role, error: logError });
    }

    console.log('[admin-profiles] role updated', { targetUserId: id, role, adminUserId: adminUser.id });
    // The target must obtain a fresh JWT (re-login or token refresh) before
    // the new claim takes effect in RLS / function checks.
    return jsonResponse({ id, role, requiresReauth: true });
  }

  // ─── listAccountStatusLog ───────────────────────────────────────────────
  // Real (non-mock) read path for the admin audit-log screen's 'user'
  // category -- see lib/services/audit-log-service.ts, which previously
  // returned 100% hardcoded mock rows for every category. This surfaces the
  // account_status_change rows written above, plus the role_change rows from
  // updateRole -- both are user-account mutations an operator audits together.
  if (action === 'listAccountStatusLog') {
    const { data, error } = await supabase
      .from('admin_action_log')
      .select('id, admin_user_id, target_user_id, action_type, reason, result, metadata, created_at')
      .in('action_type', ['account_status_change', 'role_change'])
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) {
      console.error('[admin-profiles] listAccountStatusLog failed', { error });
      return jsonResponse({ error: 'Failed to fetch account status log' }, 500);
    }
    return jsonResponse({ entries: data ?? [] });
  }

  return jsonResponse({ error: 'Unknown action' }, 400);
});
