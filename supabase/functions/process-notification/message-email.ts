// Emails about chat messages (#1192).
//
// Every message used to send a push and an email, so five short messages in a
// minute were five of each, and email went to people who already had the push.
// That teaches people to mute Bounty, and then they miss the notices that
// matter.
//
// Email is now for the people a push can't reach: no app, notifications off, a
// dead device, quiet hours. It waits a minute, then says everything in that
// chat that is still unread, once. Someone reading the chat on the website
// gets none. Someone who closed it gets one within a couple of minutes. While
// the chat stays unread there is at most one every half hour, and a message is
// never dropped: it goes into the next one.
//
// The wait is an outbox row of its own (data.unreadEmail, data.notBefore),
// which drain_notifications_outbox picks up when it is due. index.ts does the
// sending; this file decides whether, when and what.

type Admin = { from: (table: string) => any }

/** Long enough for someone reading the chat to have read it, and for a burst to finish. */
export const MESSAGE_EMAIL_WAIT_MS = 60_000
/** At most one email per chat this often while it stays unread. */
export const MESSAGE_EMAIL_GAP_MS = 30 * 60_000

const isoTime = (value: unknown): number => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? ms : 0
}

/** The outbox row that is a waiting email, not a new message. */
export function isWaitingMessageEmail(data: Record<string, unknown>): boolean {
  return data.type === 'message' && data.unreadEmail === true
}

/**
 * True while a row says "not before" a time that hasn't come. The insert
 * trigger on an older database sends every row to the worker at once, so the
 * worker checks for itself. A few seconds' grace: the clocks differ, and a row
 * the drain considers due must not wait for another round.
 */
export function isNotDueYet(data: Record<string, unknown>, now: Date): boolean {
  return isoTime(data.notBefore) > now.getTime() + 5_000
}

/** One email waits per person per chat. */
export function waitingEmailKey(conversationId: string, userId: string): string {
  return `message-email:${conversationId}:${userId}`
}

const sentEmailPrefix = (conversationId: string, userId: string) => `message:${conversationId}:${userId}:`

/** Claimed before sending, so one waiting row can never send twice. */
export function sentEmailKey(conversationId: string, userId: string, outboxId: string): string {
  return `${sentEmailPrefix(conversationId, userId)}${outboxId}`
}

/** When the next email for a chat may go: after the wait, the gap and quiet hours. */
export function nextMessageEmailAt(p: { now: Date; lastEmailAt: string | null; quietMinutesLeft: number }): Date {
  const now = p.now.getTime()
  return new Date(
    Math.max(
      now + MESSAGE_EMAIL_WAIT_MS,
      p.lastEmailAt ? isoTime(p.lastEmailAt) + MESSAGE_EMAIL_GAP_MS : 0,
      now + Math.max(0, p.quietMinutesLeft) * 60_000,
    ),
  )
}

/** Minutes until someone's quiet hours end; 0 when they aren't in them. */
export function quietMinutesLeft(start: number | null, end: number | null, tz: string | null, now: Date): number {
  if (start == null || end == null || !tz || start === end) return 0
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    }).formatToParts(now)
    const of = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? '0')
    const minute = of('hour') * 60 + of('minute')
    const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end
    return inside ? (end - minute + 1440) % 1440 : 0
  } catch (_e) {
    return 0
  }
}

/**
 * "Message from sam" is the notice's own title (handle_new_message_notification).
 * With more than one waiting it says how many; the text is the newest.
 */
export function buildMessageEmail(p: { title: string; body: string; unread: number }): { title: string; body: string } {
  const title = p.title.trim() || 'New message'
  if (p.unread <= 1) return { title, body: p.body }
  const who = title.startsWith('Message from ') ? ` from ${title.slice('Message from '.length)}` : ''
  return { title: `${p.unread} new messages${who}`, body: p.body ? `The latest: ${p.body}` : '' }
}

/**
 * How many messages from someone else this person hasn't read in a chat,
 * optionally only those after `since`. null when it can't be told: the caller
 * then delivers, because a lost message is worse than a repeated one.
 */
export async function countUnread(
  admin: Admin,
  conversationId: string,
  userId: string,
  since: string | null = null,
): Promise<number | null> {
  try {
    const { data: part, error: partError } = await admin
      .from('conversation_participants')
      .select('last_read_at')
      .eq('conversation_id', conversationId)
      .eq('user_id', userId)
      .maybeSingle()
    if (partError) return null
    if (!part) return 0 // no longer in the chat
    const after = isoTime(since) > isoTime(part.last_read_at) ? since : part.last_read_at
    let query = admin
      .from('messages')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', conversationId)
      .neq('sender_id', userId)
      .neq('message_type', 'system')
    if (after) query = query.gt('created_at', after)
    const { count, error } = await query
    return error || typeof count !== 'number' ? null : count
  } catch (_e) {
    return null
  }
}

/** When this person was last emailed about this chat. */
export async function lastMessageEmailAt(admin: Admin, conversationId: string, userId: string): Promise<string | null> {
  const { data, error } = await admin
    .from('notification_email_fallbacks')
    .select('created_at')
    .eq('user_id', userId)
    .eq('notification_type', 'message')
    .like('dedupe_key', `${sentEmailPrefix(conversationId, userId)}%`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return (data as { created_at?: string } | null)?.created_at ?? null
}

export interface QueueMessageEmail {
  /** The notice that couldn't be pushed. */
  row: { title?: string | null; body?: string | null; bounty_id?: string | null }
  data: Record<string, unknown>
  userId: string
  /** Why the push didn't reach them, for the delivery record. */
  pushReason: string
  quietMinutesLeft: number
  now: Date
}

/** Puts one email on the clock for this chat, or adds to the one already waiting. */
export async function queueMessageEmail(admin: Admin, p: QueueMessageEmail): Promise<'queued' | 'failed'> {
  const conversationId = typeof p.data.conversationId === 'string' ? p.data.conversationId : null
  if (!conversationId) return 'failed'
  const key = waitingEmailKey(conversationId, p.userId)
  const text = { title: p.row.title ?? '', body: p.row.body ?? '' }
  try {
    // Already waiting: it now says this, the newest message.
    const { data: waiting, error: waitingError } = await admin
      .from('notifications_outbox')
      .update(text)
      .eq('bundle_key', key)
      .eq('status', 'pending')
      .select('id')
    if (waitingError) throw waitingError
    if (waiting && waiting.length > 0) return 'queued'

    const at = nextMessageEmailAt({
      now: p.now,
      lastEmailAt: await lastMessageEmailAt(admin, conversationId, p.userId),
      quietMinutesLeft: p.quietMinutesLeft,
    }).toISOString()
    const { error } = await admin.from('notifications_outbox').insert({
      ...text,
      recipients: [p.userId],
      bounty_id: p.row.bounty_id ?? null,
      bundle_key: key,
      status: 'pending',
      scheduled_at: at,
      data: {
        type: 'message',
        conversationId,
        ...(p.data.senderId ? { senderId: p.data.senderId } : {}),
        ...(p.data.bountyId ?? p.row.bounty_id ? { bountyId: p.data.bountyId ?? p.row.bounty_id } : {}),
        unreadEmail: true,
        notBefore: at,
        pushReason: p.pushReason,
        // The bell already has its row from the message itself.
        skipInApp: true,
      },
    })
    if (error) throw error
    return 'queued'
  } catch (e) {
    console.error('[process-notification] could not queue the message email', e)
    return 'failed'
  }
}

export type WaitingEmailResult =
  /** Sent. */
  | { result: 'sent'; unread: number }
  /** They read the chat, left it, or were already told about everything in it. */
  | { result: 'read' }
  /** Another email about this chat went out less than half an hour ago. */
  | { result: 'later'; at: string }
  /** This row already sent its email. */
  | { result: 'already_emailed' }
  | { result: 'failed' | 'no_provider'; error: string | null }

/** Sends a waiting email if there is still something to tell them. */
export async function sendWaitingMessageEmail(
  admin: Admin,
  p: {
    row: { id: string; title?: string | null; body?: string | null; bounty_id?: string | null }
    data: Record<string, unknown>
    userId: string
    now: Date
    send: (email: { title: string; body: string }) => Promise<{ result: 'sent' | 'failed' | 'no_provider'; error: string | null }>
  },
): Promise<WaitingEmailResult> {
  const conversationId = typeof p.data.conversationId === 'string' ? p.data.conversationId : null
  if (!conversationId) return { result: 'failed', error: 'no conversation' }

  const lastEmailAt = await lastMessageEmailAt(admin, conversationId, p.userId)
  const unread = (await countUnread(admin, conversationId, p.userId, lastEmailAt)) ?? 1
  if (unread === 0) return { result: 'read' }
  if (lastEmailAt && p.now.getTime() < isoTime(lastEmailAt) + MESSAGE_EMAIL_GAP_MS) {
    return { result: 'later', at: new Date(isoTime(lastEmailAt) + MESSAGE_EMAIL_GAP_MS).toISOString() }
  }

  const key = sentEmailKey(conversationId, p.userId, p.row.id)
  const { data: claimed, error: claimError } = await admin
    .from('notification_email_fallbacks')
    .upsert(
      {
        dedupe_key: key,
        user_id: p.userId,
        notification_type: 'message',
        outbox_id: p.row.id,
        bounty_id: p.data.bountyId ?? p.row.bounty_id ?? null,
        push_failure_reason: typeof p.data.pushReason === 'string' ? p.data.pushReason : null,
      },
      { onConflict: 'dedupe_key', ignoreDuplicates: true },
    )
    .select('dedupe_key')
  if (claimError) return { result: 'failed', error: `claim: ${claimError.message ?? claimError}` }
  if (!claimed || claimed.length === 0) return { result: 'already_emailed' }

  const sent = await p.send(buildMessageEmail({ title: p.row.title ?? '', body: p.row.body ?? '', unread }))
  if (sent.result === 'sent') return { result: 'sent', unread }
  // Not delivered: give the claim back so the retry can send it.
  await admin.from('notification_email_fallbacks').delete().eq('dedupe_key', key)
  return { result: sent.result, error: sent.error }
}
