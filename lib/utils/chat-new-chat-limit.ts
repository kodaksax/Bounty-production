/**
 * Chat rule: until a poster's first hire, they can start a few new chats
 * with their applicants a day (migration 20261231130000).
 *
 * The server enforces it (trigger a02_messages_new_chat_daily_limit): the
 * first message of a chat with someone who made an offer on the sender's
 * bounty is refused once the sender has started that many such chats in the
 * last 24 hours, unless they have had money held for a job before. Replies in
 * a chat someone else started, and every chat that already has messages, are
 * never limited. This module turns the refusal into copy for the composer.
 */

/** The message the server raises (fn_messages_new_chat_daily_limit). */
export const NEW_CHAT_LIMIT_REFUSAL = 'chat_new_chats_daily_limit';

/** The server's limit, used when a refusal doesn't carry it. Mirrors c_limit in 20261231130000. */
export const NEW_CHAT_DAILY_LIMIT = 3;

/** "You've started 3 new chats with applicants today. …" */
export function describeNewChatLimit(limit: number = NEW_CHAT_DAILY_LIMIT): string {
  const chats = limit === 1 ? 'chat' : 'chats';
  return (
    `You've started ${limit} new ${chats} with applicants today. Until your first hire, ` +
    `you can start up to ${limit} a day. You can still reply to anyone who messages you, ` +
    'and the limit goes away once you hire someone.'
  );
}

/** True when a send failed because of the server's daily new-chat limit. */
export function isNewChatLimitRefusal(error: unknown): boolean {
  if (!error) return false;
  const e = error as { message?: unknown; name?: unknown };
  return String(e.message ?? error).includes(NEW_CHAT_LIMIT_REFUSAL) || e.name === 'NewChatLimitError';
}

/** The limit the server put in the refusal's DETAIL, or the default. */
export function limitFromRefusal(error: unknown): number {
  const n = Number.parseInt(String((error as { details?: unknown } | null)?.details ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : NEW_CHAT_DAILY_LIMIT;
}

/** Thrown by sendMessage when the server refuses a message under this rule. */
export class NewChatLimitError extends Error {
  readonly limit: number;
  constructor(limit: number = NEW_CHAT_DAILY_LIMIT) {
    super(describeNewChatLimit(limit));
    this.name = 'NewChatLimitError';
    this.limit = limit;
  }
}
