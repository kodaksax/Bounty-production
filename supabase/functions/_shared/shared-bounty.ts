// What a shared bounty link may show to someone who isn't signed in.
//
// share-bounty (the page and its JSON preview) and share-og-image (the picture
// in a chat unfurl) read with the service role, so nothing but this decides. They
// used to show any bounty whose row existed: one its poster had deleted, or
// moderation had taken down, kept its title, description and city online at the
// shared address.
//
// No Deno APIs and the client is passed in, so Jest runs this file directly
// (__tests__/unit/shared-bounty.test.ts).

/** The states fn_bounty_moderation_visible hides from everyone but the two people on the job. */
const HIDDEN_MODERATION_STATES = ['flagged', 'under_review', 'hidden', 'removed']

export function isSharedBountyVisible(
  bounty: { status?: string | null } | null | undefined,
  moderationState: string | null | undefined
): boolean {
  if (!bounty || bounty.status === 'deleted') return false
  return !HIDDEN_MODERATION_STATES.includes(String(moderationState ?? ''))
}

/**
 * The bounty behind a share link, or null when there is none to show. A failed
 * moderation read counts as hidden: showing a removed job is the worse mistake,
 * and the link works again on the next try.
 */
export async function loadSharedBounty<T extends Record<string, unknown>>(
  admin: any,
  id: string,
  columns: string
): Promise<T | null> {
  const [{ data: bounty, error }, { data: moderation, error: moderationError }] = await Promise.all([
    admin.from('bounties').select(`${columns}, status`).eq('id', id).maybeSingle(),
    admin.from('bounty_moderation').select('state').eq('bounty_id', id).maybeSingle(),
  ])
  if (error) console.error('[shared-bounty] fetch error', { id, code: error.code })
  if (moderationError) {
    console.error('[shared-bounty] moderation lookup failed; treating as hidden', { id, code: moderationError.code })
    return null
  }
  return isSharedBountyVisible(bounty, moderation?.state) ? (bounty as T) : null
}

export interface SharedBountyPreview {
  id: string
  title: string
  amount: number
  is_for_honor: boolean
  category: string | null
  location: string | null
  /** Still taking offers. */
  open: boolean
}

/** The share page's facts as data, for the app's signed-out screen. Nothing the page doesn't show. */
export function sharedBountyPreview(bounty: Record<string, unknown>): SharedBountyPreview {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    id: String(bounty.id),
    title: text(bounty.title) ?? 'A job on Bounty',
    amount: Number(bounty.amount) || 0,
    is_for_honor: bounty.is_for_honor === true,
    category: text(bounty.category),
    location: text(bounty.location),
    open: bounty.status === 'open',
  }
}
