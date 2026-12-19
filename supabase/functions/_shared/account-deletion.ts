// What stands in the way of deleting an account, in words (#1163).
//
// The database decides (fn_account_deletion_blockers). This only turns its
// answer into the sentence an app version without the detailed screen shows:
// those print `message` from the response as it is.

export interface DeletionReason {
  code: string
  count?: number
  amount?: number
  withdrawable?: number
  titles?: string[]
}

export interface DeletionCheck {
  reasons: DeletionReason[]
  open_jobs: number
  pending_offers: number
  given_up: number
}

const money = (n: unknown) => `$${Number(n ?? 0).toFixed(2)}`

function jobs(reason: DeletionReason): string {
  const count = Number(reason.count ?? 0)
  const title = reason.titles?.[0]
  return count === 1 && title ? `“${title}”` : `${count} jobs`
}

function sentence(reason: DeletionReason): string {
  switch (reason.code) {
    case 'job_as_poster':
      return `Finish or cancel ${jobs(reason)}.`
    case 'job_as_helper':
      return `Finish ${jobs(reason)}, or ask to cancel.`
    case 'open_dispute':
      return `Wait for the dispute on ${jobs(reason)} to be decided.`
    case 'money_held':
      return `${money(reason.amount)} is still held for ${jobs(reason)}. Contact support to get it back.`
    case 'withdrawal_pending':
      return `Wait for ${money(reason.amount)} to reach your bank.`
    case 'balance':
      return `Withdraw the ${money(reason.amount)} in your wallet, or contact support if you can't.`
    case 'balance_owed':
      return `Your wallet is ${money(reason.amount)} below zero. Contact support.`
    default:
      return 'Contact support about your account.'
  }
}

/** The database's answer, or null when it isn't one. Null must never read as "nothing in the way". */
export function readDeletionCheck(data: unknown): DeletionCheck | null {
  if (!data || typeof data !== 'object') return null
  const raw = data as Record<string, unknown>
  if (!Array.isArray(raw.reasons)) return null
  return {
    reasons: raw.reasons.filter((r): r is DeletionReason => !!r && typeof (r as DeletionReason).code === 'string'),
    open_jobs: Number(raw.open_jobs ?? 0),
    pending_offers: Number(raw.pending_offers ?? 0),
    given_up: Number(raw.given_up ?? 0),
  }
}

export function describeDeletionBlock(reasons: DeletionReason[]): string {
  return ['Your account was not deleted. First:', ...reasons.map((r) => `• ${sentence(r)}`)].join('\n')
}
