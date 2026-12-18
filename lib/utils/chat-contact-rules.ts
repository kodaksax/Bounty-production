/**
 * Chat rule: no phone numbers or email addresses until money is held.
 *
 * The server enforces it (trigger a01_messages_contact_before_escrow,
 * migration 20261218130000): a message with a phone number or email address
 * is refused unless the sender and the other person are the poster and hired
 * helper of an in-progress job whose money is held. This module is the app's
 * copy of the detection, so the composer can explain before sending.
 *
 * Detection is findContactInfo from the offer-message rules (#1078), which
 * already undoes spelled-out digits, "(at)", "dot com" and spaced dots. Links
 * are not blocked in chat; off-platform-risk.ts keeps warning about them.
 */
import { SUPPORT_EMAIL } from '../constants/support';
import { findContactInfo } from './application-message-rules';

export type ChatContactKind = 'phone' | 'email';

/** The message the server raises (fn_messages_contact_before_escrow). */
export const CHAT_CONTACT_REFUSAL = 'chat_contact_info_before_escrow';

const SUPPORT_EMAIL_RE = new RegExp(SUPPORT_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
/** Bounty's own support phone, +1 (949) 370-0909, in any punctuation. */
const SUPPORT_PHONE_RE = /(?:\+?1[ .()-]*)?\(?949\)?[ .()-]*370[ .()-]*0909/g;

/** Phone/email in a chat message, ignoring Bounty's own support contact. */
export function findChatContactInfo(text: string | null | undefined): ChatContactKind[] {
  if (!text || !text.trim()) return [];
  const scrubbed = text.replace(SUPPORT_EMAIL_RE, ' ').replace(SUPPORT_PHONE_RE, ' ');
  return findContactInfo(scrubbed).filter((k): k is ChatContactKind => k === 'phone' || k === 'email');
}

const WORDS: Record<ChatContactKind, string> = { phone: 'phone number', email: 'email address' };

/** "Remove the phone number and email address. …" */
export function describeChatContactBlock(kinds: ChatContactKind[]): string {
  const ordered = (['phone', 'email'] as ChatContactKind[]).filter((k) => kinds.includes(k));
  const what = ordered.length === 0
    ? 'contact details'
    : `the ${ordered.map((k) => WORDS[k]).join(' and ')}`;
  return `Remove ${what} to send this. You can share contact details once the poster has hired someone and the job's money is held, so the job stays protected.`;
}

/** True when a send failed because of the server's chat contact rule. */
export function isChatContactRefusal(error: unknown): boolean {
  if (!error) return false;
  const e = error as { message?: unknown; details?: unknown; code?: unknown };
  return String(e.message ?? error).includes(CHAT_CONTACT_REFUSAL)
    || (e as { name?: unknown }).name === 'ChatContactBlockedError';
}

/** Kinds the server listed in the refusal's DETAIL ("phone,email"). */
export function kindsFromRefusal(error: unknown): ChatContactKind[] {
  const details = String((error as { details?: unknown } | null)?.details ?? '');
  return details.split(',').map((s) => s.trim())
    .filter((k): k is ChatContactKind => k === 'phone' || k === 'email');
}

/** Thrown by sendMessage when the server refuses a message under this rule. */
export class ChatContactBlockedError extends Error {
  readonly kinds: ChatContactKind[];
  constructor(kinds: ChatContactKind[]) {
    super(describeChatContactBlock(kinds));
    this.name = 'ChatContactBlockedError';
    this.kinds = kinds;
  }
}
