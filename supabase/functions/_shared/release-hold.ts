// Release review hold, shared by POST /wallet/release (v1) and
// POST /bounty-payments/release (v2/v3). The rule and its thresholds live in
// the database (migration 20261209120000); this turns its answer into the HTTP
// reply, and refuses to move money when it cannot get an answer.
//
// Pure module (no Deno APIs) so jest can exercise it.

export interface HoldRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>
  ): PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
}

export interface HoldLookupClient {
  from(table: string): {
    select(columns: string): {
      eq(
        column: string,
        value: string
      ): {
        maybeSingle(): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
      };
    };
  };
}

export type ReleaseRail = 'v1' | 'v2' | 'v3';

export const RELEASE_UNDER_REVIEW_CODE = 'release_under_review';
export const RELEASE_REJECTED_CODE = 'release_review_rejected';

export const RELEASE_UNDER_REVIEW_MESSAGE =
  'Our team checks some payments before they go out, and this is one of them. The money is still held, and you do not need to do anything.';
export const RELEASE_REJECTED_MESSAGE =
  'Our team did not approve this payment. The money is still held. Please contact support.';

export interface HoldReply {
  ok: false;
  status: number;
  body: Record<string, unknown>;
}

export type HoldCheck = { ok: true } | HoldReply;

function unavailable(): HoldReply {
  return {
    ok: false,
    status: 503,
    body: {
      error: 'We could not check this payment just now. Nothing was sent — please try again.',
      code: 'release_check_unavailable',
      released: false,
      retryable: true,
    },
  };
}

function held(rejected: boolean, reviewId: unknown): HoldReply {
  return {
    ok: false,
    status: 409,
    body: {
      error: rejected ? RELEASE_REJECTED_MESSAGE : RELEASE_UNDER_REVIEW_MESSAGE,
      code: rejected ? RELEASE_REJECTED_CODE : RELEASE_UNDER_REVIEW_CODE,
      // No transferId: callers treat release_pending as "sent" only with one.
      status: 'release_pending',
      released: false,
      retryable: false,
      reviewId: typeof reviewId === 'string' ? reviewId : null,
    },
  };
}

/** Must be called before any money moves. Anything but a clear "release" stops. */
export async function checkReleaseHold(
  client: HoldRpcClient,
  params: {
    bountyId: string;
    posterId: string;
    hunterId: string;
    grossAmount: number;
    /** When the money for this bounty was taken. null = unknown (held). */
    fundedAt: string | null;
    rail: ReleaseRail;
  }
): Promise<HoldCheck> {
  let data: unknown;
  try {
    const res = await client.rpc('fn_evaluate_release_hold', {
      p_bounty_id: params.bountyId,
      p_poster_id: params.posterId,
      p_hunter_id: params.hunterId,
      p_gross: params.grossAmount,
      p_funded_at: params.fundedAt,
      p_rail: params.rail,
    });
    if (res.error) {
      console.error('[release-hold] check failed; refusing to release', {
        bountyId: params.bountyId,
        code: res.error.code,
        message: res.error.message,
      });
      return unavailable();
    }
    data = res.data;
  } catch (err) {
    console.error('[release-hold] check threw; refusing to release', {
      bountyId: params.bountyId,
      err: String(err),
    });
    return unavailable();
  }

  const answer = data as { decision?: unknown; review_id?: unknown } | null;
  if (answer?.decision === 'release') return { ok: true };
  if (answer?.decision === 'hold') return held(false, answer.review_id);
  if (answer?.decision === 'rejected') return held(true, answer.review_id);
  console.error('[release-hold] unreadable answer; refusing to release', {
    bountyId: params.bountyId,
  });
  return unavailable();
}

/** For cancel/refund routes: a held bounty's money stays where it is. */
export async function checkRefundNotHeld(
  client: HoldLookupClient,
  bountyId: string
): Promise<HoldCheck> {
  try {
    const { data, error } = await client
      .from('release_reviews')
      .select('id, status')
      .eq('bounty_id', bountyId)
      .maybeSingle();
    if (error) {
      console.error('[release-hold] refund check failed', { bountyId, message: error.message });
      return unavailable();
    }
    const row = data as { id?: string; status?: string } | null;
    if (row?.status === 'release_pending') return held(false, row.id);
    if (row?.status === 'rejected') return held(true, row.id);
    return { ok: true };
  } catch (err) {
    console.error('[release-hold] refund check threw', { bountyId, err: String(err) });
    return unavailable();
  }
}

export type ApprovalResult =
  | { ok: true; posterId: string; hunterId: string; rail: ReleaseRail }
  | HoldReply;

/**
 * An admin approving a held release. The database verifies that `adminId` (from
 * the verified token) is a live admin, records the decision and the audit row,
 * and returns whose release to run.
 */
export async function approveReleaseReview(
  client: HoldRpcClient,
  params: { reviewId: string; adminId: string; bountyId: string; rails: ReleaseRail[] }
): Promise<ApprovalResult> {
  const { data, error } = await client.rpc('fn_approve_release_review', {
    p_review_id: params.reviewId,
    p_admin_id: params.adminId,
    p_bounty_id: params.bountyId,
    p_rails: params.rails,
  });
  if (error) {
    const known: Record<string, { status: number; code: string; error: string }> = {
      admin_only: { status: 403, code: 'admin_only', error: 'Admin access required.' },
      release_review_own_bounty: {
        status: 403,
        code: 'release_review_own_bounty',
        error: 'Another admin must decide a payment you are part of.',
      },
      release_review_not_found: {
        status: 404,
        code: 'release_review_not_found',
        error: 'No held release matches this bounty.',
      },
      release_review_already_settled: {
        status: 409,
        code: 'release_review_already_settled',
        error: 'This payment has already been settled.',
      },
    };
    const match = known[String(error.message ?? '').trim()];
    if (!match) {
      console.error('[release-hold] approve failed', {
        reviewId: params.reviewId,
        code: error.code,
        message: error.message,
      });
      return unavailable();
    }
    return { ok: false, status: match.status, body: { error: match.error, code: match.code } };
  }
  const row = data as { poster_id?: string; hunter_id?: string; rail?: ReleaseRail } | null;
  if (!row?.poster_id || !row.hunter_id || !row.rail) return unavailable();
  return { ok: true, posterId: row.poster_id, hunterId: row.hunter_id, rail: row.rail };
}

/**
 * After an approved release has gone out. Never throws: the money has moved,
 * and the job's status can be repaired by approving again.
 */
export async function finishReviewedRelease(
  client: HoldRpcClient,
  reviewId: string
): Promise<void> {
  try {
    const { error } = await client.rpc('fn_finish_reviewed_release', { p_review_id: reviewId });
    if (error) {
      console.error('[release-hold] released, but could not finish the job', {
        reviewId,
        message: error.message,
      });
    }
  } catch (err) {
    console.error('[release-hold] released, but could not finish the job', {
      reviewId,
      err: String(err),
    });
  }
}
