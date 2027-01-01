// Two wallet balances (migration 20261203120000_wallet_two_balances.sql).
//
//   profiles.balance               everything the user can spend
//   profiles.withdrawable_balance  the part earned from completed bounties,
//                                  the only part that can be cashed out
//
// Money added by card can be spent on bounties or returned to the card it
// came from ("Return unspent money to my card"). The SQL functions own every
// balance change; this module holds the small decisions the edge functions
// make around them, kept pure so jest can test them.

/** metadata.purpose on a Stripe Refund created by POST /wallet/refund-to-card. */
export const WALLET_CARD_REFUND_PURPOSE = 'wallet_refund_to_card'

/**
 * Deposits older than this are not refunded from the app; their amount opens
 * a support case. Card refunds have no hard Stripe limit, but other methods
 * stop at 180 days and old card refunds fail when the card is closed.
 */
export const CARD_REFUND_WINDOW_DAYS = 180

/**
 * Whether POST /wallet/refund-to-card serves the signed-in person themselves.
 * Off unless WALLET_SELF_REFUND_ENABLED is exactly "true" (Dec 24 owner
 * decision: no one-tap return to card; support handles refunds of money that
 * was never spent). Older app builds still show the button, so the endpoint
 * itself refuses; flipping the secret back to "true" restores self-serve
 * refunds without a code change.
 */
export function selfServeCardRefundEnabled(flag: string | null | undefined): boolean {
  return typeof flag === 'string' && flag.trim().toLowerCase() === 'true'
}

/** What an older app build shows when it taps the removed button. */
export const SELF_REFUND_OFF_MESSAGE =
  'To get money you added and never spent back on your card, contact Bounty support from the Help screen and a person will take care of it.'

export interface WalletProfileLike {
  balance?: number | string | null
  withdrawable_balance?: number | string | null
  balance_on_hold?: number | string | null
  account_status?: string | null
}

const n = (v: unknown): number => {
  const x = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0
  return Number.isFinite(x) ? x : 0
}
const cents = (x: number): number => Math.round(x * 100) / 100

/** What can be cashed out now: earned money less anything held by a dispute. */
export function cashOutAvailable(p: WalletProfileLike | null | undefined): number {
  if (!p) return 0
  return Math.max(0, cents(n(p.withdrawable_balance) - n(p.balance_on_hold)))
}

/**
 * Unspent added money that can go back to the card. 0 for suspended/banned.
 *
 * `heldEarnings` is wallet_uncleared_earnings_hold(): earnings credited under
 * an earnings hold that an admin has not cleared. They are spendable, but
 * they are not money the user added, so they never go to a card. Same rule
 * as begin_wallet_card_refund, which enforces it.
 */
export function refundableToCard(p: WalletProfileLike | null | undefined, heldEarnings: number = 0): number {
  if (!p) return 0
  if ((p.account_status ?? 'active') !== 'active') return 0
  return Math.max(
    0,
    cents(n(p.balance) - n(p.withdrawable_balance) - n(p.balance_on_hold) - n(heldEarnings))
  )
}

/** The subset of PaymentIntent.last_payment_error the velocity rule reads. */
export interface PaymentErrorLike {
  code?: string | null
  decline_code?: string | null
  type?: string | null
}

/**
 * A decline that counts toward the "2 fraud declines in 24 h" rule: Radar
 * blocks and issuer fraud declines. Stripe reports a Radar block as
 * `card_declined` with decline_code `fraudulent` (risk) or
 * `merchant_blacklist` (a block-list rule).
 */
const FRAUD_DECLINE_CODES = new Set(['fraudulent', 'merchant_blacklist', 'stolen_card', 'lost_card'])

export function isFraudDecline(err: PaymentErrorLike | null | undefined): boolean {
  if (!err) return false
  return FRAUD_DECLINE_CODES.has(String(err.decline_code ?? '').toLowerCase())
}

/** The subset of a Stripe Refund needed to route it. */
export interface RefundRouteLike {
  id: string
  status?: string | null
  metadata?: Record<string, string> | null
}

/** The wallet_transactions row a card refund settles, or null if it is not one. */
export function walletCardRefundTxId(refund: RefundRouteLike | null | undefined): string | null {
  const md = refund?.metadata
  if (!md || md.purpose !== WALLET_CARD_REFUND_PURPOSE) return null
  const tx = md.wallet_tx_id
  return typeof tx === 'string' && /^[0-9a-f-]{36}$/i.test(tx) ? tx : null
}

/**
 * True when Stripe definitely did not create the refund, so the reserved
 * amount can go straight back to the wallet. Anything else (network error,
 * 5xx, rate limit, unknown) leaves the row pending: the refund may exist, and
 * the webhook or reconciliation settles it. Never put money back on a guess.
 */
export function isDefinitiveRefundFailure(err: { type?: string; statusCode?: number } | null | undefined): boolean {
  if (!err) return false
  // Same key, different request: the first refund may well exist.
  if (err.type === 'StripeIdempotencyError') return false
  if (err.type === 'StripeInvalidRequestError' || err.type === 'StripeCardError') return true
  return typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 &&
    err.statusCode !== 409 && err.statusCode !== 429
}

/**
 * Why an admin's return-to-card was refused, in words for the admin. null for
 * an error that isn't a refusal. In every case nothing moved.
 */
export function adminCardRefundRefusal(
  err: { code?: string | null; message?: string | null } | null | undefined
): { error: string; code: string; status: number } | null {
  const msg = String(err?.message ?? '')
  if (err?.code === 'PGRST202' || err?.code === '42883') {
    return { error: "Return to card isn't set up on this server yet. Nothing was moved.", code: 'card_refund_unavailable', status: 503 }
  }
  if (/account_not_active/.test(msg)) {
    return { error: 'This account is suspended or banned, so money can’t be returned from here. Nothing was moved.', code: 'card_refund_not_available', status: 409 }
  }
  if (/frozen/i.test(msg)) {
    return { error: 'This balance is frozen while a payment dispute is open. Nothing was moved.', code: 'balance_frozen', status: 409 }
  }
  if (/nothing_to_refund|refund_exceeds_unspent/.test(msg)) {
    return { error: 'The unspent amount has changed. Nothing was moved. Reload this user and check again.', code: 'refund_exceeds_unspent', status: 409 }
  }
  return null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

/** profiles.withdrawable_balance for analytics. Never throws; null if unread. */
export async function readWithdrawableBalance(supabase: any, userId: string | null | undefined): Promise<number | null> {
  if (!userId) return null
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('withdrawable_balance')
      .eq('id', userId)
      .maybeSingle()
    if (error || !data) return null
    const v = Number((data as { withdrawable_balance?: unknown }).withdrawable_balance)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}
