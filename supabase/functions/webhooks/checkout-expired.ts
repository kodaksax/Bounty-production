/**
 * checkout.session.expired for flow_type = 'bounty_creation': a website post
 * whose Stripe Checkout ran out (bounty-checkout sets 30 minutes) without a
 * payment or a saved card.
 *
 * Marks the pending_bounties row 'expired', the state /bounty-checkout/status
 * already reports and the status check already allows. Before this the event
 * fell through to `default`, so every abandoned post stayed 'pending_payment'
 * forever and nothing on the server could count abandonment.
 *
 * No money moves. An expired session took no payment and saved no card, so
 * there is nothing to refund or detach. Only a row still 'pending_payment'
 * changes: 'paid', 'awaiting_sign_in', 'created' and 'failed' are never
 * touched, and a row linked to a different session is left alone.
 *
 * Safe to repeat: a redelivery matches no row, changes nothing, and sends no
 * event. A database error throws, so the 500 makes Stripe retry.
 */

import { buildWebCheckoutExpiredEvent, type SendServerEvent } from '../_shared/web-marketplace-events.ts';

// deno-lint-ignore no-explicit-any
type AnyClient = any;

const DB_TIMEOUT_MS = 8000;
function withDbTimeout<T>(query: PromiseLike<T>): Promise<T> {
  return Promise.race([
    Promise.resolve(query),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(Object.assign(new Error('DB_TIMEOUT'), { code: 'DB_TIMEOUT' })),
        DB_TIMEOUT_MS
      )
    ),
  ]);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Checkout Session ids are cs_test_… / cs_live_…; checked because the id goes
// into a PostgREST filter string.
const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]+$/;

export type CheckoutExpiredOutcome =
  | 'expired' // this call moved the row to 'expired'
  | 'unchanged' // no open row for this session (already settled, or a replay)
  | 'not_a_bounty' // another flow's session
  | 'no_pending_id'; // a bounty session without a usable pending id

export interface CheckoutExpiredParams {
  supabase: AnyClient;
  session: {
    id: string;
    mode?: string | null;
    expires_at?: number | null;
    metadata?: Record<string, string> | null;
    client_reference_id?: string | null;
  };
  sendEvent: SendServerEvent;
}

export async function handleBountyCheckoutExpired(
  params: CheckoutExpiredParams
): Promise<CheckoutExpiredOutcome> {
  const { supabase, session, sendEvent } = params;

  if (session.metadata?.flow_type !== 'bounty_creation') return 'not_a_bounty';

  const pendingBountyId =
    session.metadata?.pending_bounty_id ?? session.client_reference_id ?? null;
  if (!pendingBountyId || !UUID_PATTERN.test(pendingBountyId) || !SESSION_ID_PATTERN.test(session.id)) {
    console.warn('[webhooks] checkout.session.expired: bounty session without a usable pending id', {
      sessionId: session.id,
    });
    return 'no_pending_id';
  }

  // bounty-checkout links the session after creating it, and that link is
  // non-fatal, so an open row may still have no session id.
  const { data, error } = (await withDbTimeout(
    supabase
      .from('pending_bounties')
      .update({ status: 'expired', updated_at: new Date().toISOString() })
      .eq('id', pendingBountyId)
      .eq('status', 'pending_payment')
      .or(`stripe_checkout_session_id.is.null,stripe_checkout_session_id.eq.${session.id}`)
      .select('id, amount, supabase_user_id')
  )) as {
    data: Array<{ id: string; amount: unknown; supabase_user_id: string | null }> | null;
    error: { code?: string; message?: string } | null;
  };
  if (error) throw error;

  const row = data?.[0];
  if (!row) {
    console.log('[webhooks] checkout.session.expired: no open pending row, nothing to do', {
      sessionId: session.id,
      pendingBountyId,
    });
    return 'unchanged';
  }

  console.log('[webhooks] checkout.session.expired: pending bounty marked expired', {
    sessionId: session.id,
    pendingBountyId,
    mode: session.mode ?? null,
  });

  // Analytics must not change what Stripe is told.
  try {
    const event = await buildWebCheckoutExpiredEvent({
      expiredByThisCall: true,
      pendingBountyId,
      userId: row.supabase_user_id ?? session.metadata?.supabase_user_id ?? null,
      checkoutMode: session.mode ?? null,
      amount: row.amount,
      expiredAt: session.expires_at ?? null,
    });
    if (event) sendEvent(event);
  } catch (err) {
    console.warn('[webhooks] web_checkout_expired not sent', { pendingBountyId, err: String(err) });
  }

  return 'expired';
}
