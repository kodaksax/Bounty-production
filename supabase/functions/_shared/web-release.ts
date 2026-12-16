// Paying a hunter from the website: which endpoint pays a bounty, how its
// answer reads, and in which order paying and approving happen.
//
// Shared by poster-web (the Manage page) and web-account (the conversation
// page). They used to each have their own version, and both were wrong in a
// different way (#1182):
//   - both marked the work approved before paying for it, so a payment that
//     didn't go through left the hunter told "approved, payment is on its way"
//     with nothing sent, and nobody reminded;
//   - the Manage page paid every bounty through the card endpoint, which has
//     no record of a wallet-funded one, so those were never paid at all.
//
// No Deno APIs, and every client is passed in, so Jest runs this file directly
// (__tests__/unit/web-release.test.ts).

// ─── Which endpoint ───────────────────────────────────────────────────────

/** Which release endpoint pays a bounty, by bounties.payment_architecture_version. */
export function releaseRoute(version: number | null | undefined): 'wallet' | 'bounty-payments' | null {
  const v = Number(version)
  if (v === 1) return 'wallet'
  if (v === 2 || v === 3) return 'bounty-payments'
  return null
}

/**
 * v3 charges the poster's card at release, and refuses to until the work reads
 * `approved` (code not_approved), so there the approval has to come first. Its
 * own funding states keep a v3 bounty that can't be paid yet from being lost.
 */
export function approvalComesFirst(version: number | null | undefined): boolean {
  return Number(version) === 3
}

// ─── Release responses ────────────────────────────────────────────────────

export type ReleaseOutcome =
  | { ok: true; state: 'paid' | 'sending' | 'balance_credited'; transferId: string | null; transactionId: string | null }
  | { ok: false; waitingOnHunter: boolean; code: string; message: string; httpStatus: number }

/** Codes a release returns when the hunter cannot receive a payout yet (v2 and v3 differ). */
export const HUNTER_PAYOUT_SETUP_CODES = ['hunter_not_onboarded', 'hunter_payouts_disabled', 'payouts_disabled']

/** Reads a bounty-payments /release response (v2 and v3). */
export function interpretPaymentsRelease(httpStatus: number, body: any): ReleaseOutcome {
  const status = typeof body?.status === 'string' ? body.status : null
  const transferId = typeof body?.transferId === 'string' && body.transferId ? body.transferId : null

  if (status === 'released' && transferId) {
    return { ok: true, state: 'paid', transferId, transactionId: null }
  }
  // 200 for a new request; 409 when the same transfer was already requested.
  if (status === 'release_pending' && transferId && (httpStatus === 200 || httpStatus === 409)) {
    return { ok: true, state: 'sending', transferId, transactionId: null }
  }
  return releaseFailure(httpStatus, body)
}

/** Reads a wallet /release response (v1). */
export function interpretWalletRelease(httpStatus: number, body: any): ReleaseOutcome {
  if (httpStatus === 200 && body?.success === true) {
    return {
      ok: true,
      state: 'balance_credited',
      transferId: null,
      transactionId: typeof body.transactionId === 'string' ? body.transactionId : null,
    }
  }
  // Already released earlier: the ledger row exists and is completed.
  if (
    body?.code === 'duplicate_transaction' &&
    body?.settlementType === 'release' &&
    body?.settlementStatus === 'completed'
  ) {
    return { ok: true, state: 'balance_credited', transferId: null, transactionId: null }
  }
  return releaseFailure(httpStatus, body)
}

function releaseFailure(httpStatus: number, body: any): ReleaseOutcome {
  const code = typeof body?.code === 'string' ? body.code : `http_${httpStatus}`
  const waitingOnHunter = HUNTER_PAYOUT_SETUP_CODES.includes(code)
  const serverMessage = typeof body?.error === 'string' ? body.error.trim() : ''
  return {
    ok: false,
    waitingOnHunter,
    code,
    message: waitingOnHunter
      ? 'The hunter needs to finish their payout setup before they can be paid. We’ve let them know. Your payment stays held until then.'
      : serverMessage || 'We couldn’t release the payment. Nothing was sent. Please try again.',
    httpStatus: httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502,
  }
}

// ─── Order ────────────────────────────────────────────────────────────────

export type ApprovalWrite = 'approved' | 'conflict' | 'failed'

export type PayThenApproveResult<R> =
  /** Sent, and the work is approved. `release` is null when it was sent earlier. */
  | { step: 'done'; release: R | null }
  /** Nothing was sent. `approved` is false unless the work already was. */
  | { step: 'not_released'; release: R; approved: boolean }
  /** v3 only: the approval could not be saved, so nothing was sent. */
  | { step: 'approval_refused'; why: 'conflict' | 'failed' }
  /** Sent, but the approval could not be saved. Repeating finishes it. */
  | { step: 'not_recorded'; release: R | null }

/**
 * Approves paid work the way the app does (lib/services/completion-approval.ts):
 * the payment goes first, and the work is marked approved only once it was sent.
 *
 * Everything that reads `approved` relies on that. It tells the hunter "Work
 * approved, payment is on its way", it shows the poster "Paying Ana…" with
 * nothing to press, and it ends the 24h/48h/72h review reminders. So a payment
 * that didn't go through leaves the work waiting for review, where the poster
 * can press the button again and the reminders keep running.
 */
export async function payThenApprove<R>(steps: {
  approvalFirst: boolean
  /** The work already reads `approved`. */
  approved: boolean
  /** Null when the payment was already sent. Each endpoint is safe to repeat. */
  release: (() => Promise<R>) | null
  wasSent: (release: R) => boolean
  approve: () => Promise<ApprovalWrite>
}): Promise<PayThenApproveResult<R>> {
  let approved = steps.approved
  if (steps.approvalFirst && !approved) {
    const wrote = await steps.approve()
    if (wrote !== 'approved') return { step: 'approval_refused', why: wrote }
    approved = true
  }

  let release: R | null = null
  if (steps.release) {
    const answer = await steps.release()
    if (!steps.wasSent(answer)) return { step: 'not_released', release: answer, approved }
    release = answer
  }

  if (!approved && (await steps.approve()) !== 'approved') return { step: 'not_recorded', release }
  return { step: 'done', release }
}

// ─── Writes ───────────────────────────────────────────────────────────────

/**
 * Marks a submission approved with the poster's own token: the same write the
 * app makes, so RLS and fn_completion_submissions_guard decide. `from` is the
 * statuses it may move from; a submission someone already approved is fine.
 */
export async function recordApproval(
  clients: { asUser: any; admin: any },
  submissionId: string,
  from: string[],
  logTag: string
): Promise<ApprovalWrite> {
  const { data, error } = await clients.asUser
    .from('completion_submissions')
    .update({ status: 'approved', reviewed_at: new Date().toISOString() })
    .eq('id', submissionId)
    .in('status', from)
    .select('id')
    .maybeSingle()
  if (error) {
    console.error(`[${logTag}] approval not saved`, { submissionId, code: error.code, message: error.message })
    return 'failed'
  }
  if (data) return 'approved'
  const { data: current, error: readError } = await clients.admin
    .from('completion_submissions')
    .select('status')
    .eq('id', submissionId)
    .maybeSingle()
  if (readError) {
    console.error(`[${logTag}] approval not confirmed`, { submissionId, code: readError.code, message: readError.message })
    return 'failed'
  }
  return current?.status === 'approved' ? 'approved' : 'conflict'
}

/**
 * The payout card in the conversation. A wallet release has no trigger that
 * writes it (the v1 ledger is left as it is), so the website records it,
 * pointing at the release row. Never fails the payment it describes.
 */
export async function recordWalletPayoutCard(
  admin: any,
  card: { bountyId: string; hunterId: string; posterId: string; transactionId: string | null },
  logTag: string
): Promise<void> {
  let txId = card.transactionId
  if (!txId) {
    const { data } = await admin
      .from('wallet_transactions')
      .select('id')
      .eq('bounty_id', card.bountyId)
      .eq('type', 'release')
      .eq('status', 'completed')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    txId = data?.id ?? null
  }
  if (!txId) return
  const { error } = await admin.rpc('fn_upsert_thread_event', {
    p_bounty_id: card.bountyId,
    p_hunter_id: card.hunterId,
    p_event_type: 'payout',
    p_ref_id: txId,
    p_sender_id: card.posterId,
    p_fallback_text: 'Released the payment.',
  })
  if (error) console.warn(`[${logTag}] payout card not recorded`, { bountyId: card.bountyId, code: error.code })
}
