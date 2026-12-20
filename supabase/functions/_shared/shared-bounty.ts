// What a shared bounty link may show to someone who isn't signed in.
//
// share-bounty (the page and its JSON preview) and share-og-image (the picture
// in a chat unfurl) read with the service role, so nothing but this decides. They
// used to show any bounty whose row existed: one its poster had deleted, or
// moderation had taken down, kept its title, description and city online at the
// shared address. So does one by a suspended or banned poster, which the app holds
// (fn_bounty_moderation_visible).
//
// No Deno APIs and the client is passed in, so Jest runs this file directly
// (__tests__/unit/shared-bounty.test.ts).

/** The states fn_bounty_moderation_visible hides from everyone but the two people on the job. */
const HIDDEN_MODERATION_STATES = ['flagged', 'under_review', 'hidden', 'removed']
/** The accounts whose jobs it hides. */
const HELD_ACCOUNT_STATUSES = ['suspended', 'banned']

export function isSharedBountyVisible(
  bounty: { status?: string | null } | null | undefined,
  moderationState: string | null | undefined,
  posterStatus: string | null | undefined
): boolean {
  if (!bounty || bounty.status === 'deleted') return false
  if (HELD_ACCOUNT_STATUSES.includes(String(posterStatus ?? ''))) return false
  return !HIDDEN_MODERATION_STATES.includes(String(moderationState ?? ''))
}

/** A read failed, so whether the job may be shown isn't known. Show nothing, and don't call it gone. */
export class SharedBountyUnavailable extends Error {}

/** Postgres: the link's id isn't an id at all. */
const NOT_AN_ID = '22P02'

/**
 * The bounty behind a share link, or null when there is none to show. Throws
 * SharedBountyUnavailable when a read fails: showing a removed job is the worse
 * mistake, and the link works again on the next try.
 */
export async function loadSharedBounty<T extends Record<string, unknown>>(
  admin: any,
  id: string,
  columns: string
): Promise<T | null> {
  const [{ data: bounty, error }, { data: moderation, error: moderationError }] = await Promise.all([
    admin.from('bounties').select(`${columns}, status, poster_id, user_id`).eq('id', id).maybeSingle(),
    admin.from('bounty_moderation').select('state').eq('bounty_id', id).maybeSingle(),
  ])
  if (error?.code === NOT_AN_ID) return null
  failIf(error, 'bounty', id)
  failIf(moderationError, 'moderation', id)
  if (!isSharedBountyVisible(bounty, moderation?.state, null)) return null

  const { data: poster, error: posterError } = await admin
    .from('profiles')
    .select('account_status')
    .eq('id', bounty.poster_id ?? bounty.user_id)
    .maybeSingle()
  failIf(posterError, 'poster', id)
  return isSharedBountyVisible(bounty, moderation?.state, poster?.account_status) ? (bounty as T) : null
}

function failIf(error: { code?: string } | null | undefined, read: string, id: string): void {
  if (!error) return
  console.error('[shared-bounty] read failed', { read, id, code: error.code })
  throw new SharedBountyUnavailable(read)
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
