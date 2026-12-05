// Server-side `payment_blocked` (funnel report fixes, 2026-12-03).
//
// Sent by webhooks `payment_intent.payment_failed` when the failed attempt's
// charge was blocked by Stripe Radar (charge.outcome.type = 'blocked'). The
// app's payment_failed cannot tell a Radar block from a bank decline, and a
// web checkout has no app to report it at all.
//
// Same rules as payout-events.ts: distinct_id is the payer's Supabase user id
// (metadata.user_id); the uuid is fixed per charge, so a redelivered webhook
// is deduplicated by PostHog; the timestamp is Stripe's event.created, fixed
// across redeliveries. One event per blocked charge: a payer blocked twice on
// the same PaymentIntent is two attempts, two events.
//
// Ids, amounts and enums only. Never a card fingerprint, last4, brand-level
// card detail, billing address or ZIP: the charge carries all of those, so
// this module copies named fields and nothing else.
//
// Pure module (no Deno APIs) so jest can pin the payload.

import { deterministicEventUuid, type ServerEvent } from './web-marketplace-events.ts'

export const PAYMENT_BLOCKED_EVENT_SOURCE = 'stripe_webhook'

/**
 * Which money flow a PaymentIntent belongs to. The same names as the app's
 * payment_failed `flow` (lib/utils/stripe-error.ts PaymentFlow), plus
 * 'unknown' for a purpose this module does not know.
 */
export type ServerPaymentFlow =
  | 'wallet_deposit'
  | 'bounty_publish'
  | 'accept_funding'
  | 'unknown'

/**
 * metadata.purpose → flow. Accept funding charges the poster's card with
 * purpose 'wallet_deposit' too (accept-bounty-request/logic.ts,
 * bounty-checkout shortfall); only its `request_id` tells it apart.
 */
export function paymentFlowFromMetadata(
  metadata: Record<string, string | undefined> | null | undefined
): ServerPaymentFlow {
  const purpose = metadata?.purpose
  switch (purpose) {
    case 'bounty_escrow':
    case 'bounty_escrow_v3':
    case 'bounty_escrow_checkout':
      return 'bounty_publish'
    case 'wallet_deposit':
      return metadata?.request_id ? 'accept_funding' : 'wallet_deposit'
    default:
      return 'unknown'
  }
}

/** The PaymentIntent fields this event reads. */
export interface BlockedIntentLike {
  id: string
  amount?: number | null
  currency?: string | null
  metadata?: Record<string, string | undefined> | null
}

/** The Charge fields this event reads. Nothing else is copied. */
export interface BlockedChargeLike {
  id: string
  outcome?: {
    type?: string | null
    reason?: string | null
    risk_level?: string | null
    risk_score?: number | null
    rule?: string | { id?: string | null } | null
  } | null
  payment_method_details?: {
    type?: string | null
    card?: { wallet?: { type?: string | null } | null } | null
  } | null
}

function isoFromStripeSeconds(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value * 1000).toISOString()
    : undefined
}

function ruleId(rule: unknown): string | null {
  if (typeof rule === 'string' && rule) return rule
  if (rule && typeof rule === 'object') {
    const id = (rule as { id?: unknown }).id
    if (typeof id === 'string' && id) return id
  }
  return null
}

/**
 * null unless the charge was blocked and the intent names its payer. Radar's
 * own rule id (e.g. 'block_if_high_risk') or a custom rule's id is
 * `radar_rule`; never the rule's predicate text.
 */
export async function buildPaymentBlockedEvent(args: {
  paymentIntent: BlockedIntentLike
  charge: BlockedChargeLike | null | undefined
  /** Stripe `event.created` (seconds); fixed across redeliveries. */
  stripeEventCreated?: number | null
}): Promise<ServerEvent | null> {
  const { paymentIntent, charge, stripeEventCreated } = args
  const userId = paymentIntent?.metadata?.user_id
  if (!userId || !paymentIntent?.id || !charge?.id) return null
  if (charge.outcome?.type !== 'blocked') return null

  const purpose = paymentIntent.metadata?.purpose ?? null
  return {
    event: 'payment_blocked',
    distinct_id: userId,
    uuid: await deterministicEventUuid(`payment_blocked:${charge.id}`),
    timestamp: isoFromStripeSeconds(stripeEventCreated ?? undefined),
    properties: {
      flow: paymentFlowFromMetadata(paymentIntent.metadata),
      purpose,
      amount: typeof paymentIntent.amount === 'number' ? paymentIntent.amount / 100 : null,
      currency: (paymentIntent.currency ?? 'usd').toLowerCase(),
      radar_rule: ruleId(charge.outcome?.rule),
      risk_level: charge.outcome?.risk_level ?? null,
      // Stripe's enum, e.g. 'highest_risk_level' or 'rule'.
      outcome_reason: charge.outcome?.reason ?? null,
      payment_method_type: charge.payment_method_details?.type ?? null,
      // 'apple_pay' / 'google_pay' when the card came from a wallet.
      wallet: charge.payment_method_details?.card?.wallet?.type ?? null,
      payment_intent_id: paymentIntent.id,
      charge_id: charge.id,
      platform: 'server',
      source: PAYMENT_BLOCKED_EVENT_SOURCE,
    },
  }
}

/**
 * Loads the charge, builds the event and sends it; never throws. Analytics
 * must not change whether the webhook returns 200: a throw would make Stripe
 * redeliver a failure whose ledger work already succeeded.
 */
export async function sendPaymentBlockedEvent(args: {
  paymentIntent: BlockedIntentLike & { latest_charge?: string | { id: string } | null }
  stripeEventCreated?: number | null
  retrieveCharge: (chargeId: string) => Promise<BlockedChargeLike>
  send: (event: ServerEvent) => void
}): Promise<'sent' | 'skipped' | 'error'> {
  try {
    const { paymentIntent } = args
    if (!paymentIntent?.metadata?.user_id) return 'skipped'
    const latest = paymentIntent.latest_charge
    const chargeId = typeof latest === 'string' ? latest : latest?.id
    if (!chargeId) return 'skipped'
    const charge = typeof latest === 'object' && latest && 'outcome' in latest
      ? (latest as BlockedChargeLike)
      : await args.retrieveCharge(chargeId)
    const event = await buildPaymentBlockedEvent({
      paymentIntent,
      charge,
      stripeEventCreated: args.stripeEventCreated,
    })
    if (!event) return 'skipped'
    args.send(event)
    return 'sent'
  } catch (err) {
    console.warn('[payment-blocked] not sent', { err: String(err) })
    return 'error'
  }
}
