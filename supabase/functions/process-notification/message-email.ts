// Emails about chat messages (#1192).
//
// Every chat message used to be pushed AND emailed, so five short messages in a
// minute were five of each, and the email went to people who already had the
// push. Now email is only for someone a push can't reach (no token, a dead
// device, push switched off, quiet hours), and only once while a chat stays
// unread:
//   * reading the chat starts a new stretch, so the next message can email again
//     and a reply is never silently lost;
//   * a chat left unread for days gets at most one email a day.
// If the chat was already read by the time we get here (open on the website,
// say, or read before the push receipt came back) there is nothing to say.
//
// index.ts and the notification_email_fallbacks ledger do the sending and
// claiming, as for every other fallback email. This file decides whether, and
// under which key.

export const MESSAGE_TYPE = 'message'

// deno-lint-ignore no-explicit-any
type Admin = { from: (table: string) => any }

/**
 * One email per unread stretch of one chat, per person, per UTC day.
 * last_read_at is stamped by the server (trg_stamp_conversation_read), so it
 * changes exactly when the person reads the chat.
 */
export function messageEmailKey(p: {
  conversationId: string
  userId: string
  lastReadAt: string | null
  now: Date
}): string {
  const readMs = p.lastReadAt ? Date.parse(p.lastReadAt) : NaN
  const stretch = Number.isFinite(readMs) ? String(readMs) : 'never'
  return `message:${p.conversationId}:${p.userId}:${stretch}:${p.now.toISOString().slice(0, 10)}`
}

/**
 * The key to claim before emailing `userId` about a message, or
 * 'already_read' when nothing in the chat is waiting for them.
 *
 * A lookup that fails never costs the email: without a usable read marker the
 * key falls back to the outbox row, which keeps retries of that row at one.
 */
export async function messageEmailClaim(
  admin: Admin,
  p: { data: Record<string, unknown>; userId: string; outboxId: string; now: Date }
): Promise<{ key: string } | 'already_read'> {
  const perRow = { key: `outbox:${p.outboxId}:${p.userId}` }
  const conversationId = typeof p.data.conversationId === 'string' ? p.data.conversationId.trim() : ''
  if (!conversationId) return perRow
  try {
    const { data: participant, error: participantError } = await admin
      .from('conversation_participants')
      .select('last_read_at')
      .eq('conversation_id', conversationId)
      .eq('user_id', p.userId)
      .maybeSingle()
    if (participantError) return perRow
    const lastReadAt = (participant as { last_read_at?: string | null } | null)?.last_read_at ?? null

    if (lastReadAt) {
      // The newest message decides, not this row's own time: a later message
      // may have been merged into the row (enqueue_bundled_notification).
      const { count, error: countError } = await admin
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversationId)
        .neq('sender_id', p.userId)
        .gt('created_at', lastReadAt)
      if (!countError && count === 0) return 'already_read'
    }
    return { key: messageEmailKey({ conversationId, userId: p.userId, lastReadAt, now: p.now }) }
  } catch (e) {
    console.error('[process-notification] message email lookup failed (emailing anyway)', e)
    return perRow
  }
}
