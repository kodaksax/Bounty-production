/**
 * Chat rule: no phone numbers, email addresses, links, photos or files until
 * money is held.
 *
 * The server enforces it (trigger a01_messages_contact_before_escrow,
 * migrations 20261218130000 and 20261219120000): such a message is refused
 * unless the sender and the other person are the poster and hired helper of
 * an in-progress job whose money is held. Once it is, all of it opens up.
 * This module is the app's copy of the detection, so the composer can explain
 * before sending.
 *
 * Detection is findContactInfo from the offer-message rules (#1078), which
 * already undoes spelled-out digits, "(at)", "dot com" and spaced dots.
 * Links to Bounty's own sites are fine. Attachments are known from the
 * composer, not the text, so callers add 'attachment' themselves.
 */
import { SUPPORT_EMAIL } from '../constants/support';
import { findContactInfo } from './application-message-rules';

export type ChatContactKind = 'phone' | 'email' | 'link' | 'attachment';

const KIND_ORDER: ChatContactKind[] = ['phone', 'email', 'link', 'attachment'];

/** The message the server raises (fn_messages_contact_before_escrow). */
export const CHAT_CONTACT_REFUSAL = 'chat_contact_info_before_escrow';

const SUPPORT_EMAIL_RE = new RegExp(SUPPORT_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
/** Bounty's own support phone, +1 (949) 370-0909, in any punctuation. */
const SUPPORT_PHONE_RE = /(?:\+?1[ .()-]*)?\(?949\)?[ .()-]*370[ .()-]*0909/g;
/** Links to Bounty's own sites (mirrors fn_chat_link_present, 20261219120000). */
const BOUNTY_LINK_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*bountyfinder\.(?:net|app)(?:\/\S*)?/gi;

/** Phone, email or link in a chat message, ignoring Bounty's own support contact and sites. */
export function findChatContactInfo(text: string | null | undefined): ChatContactKind[] {
  if (!text || !text.trim()) return [];
  const scrubbed = text.replace(SUPPORT_EMAIL_RE, ' ').replace(SUPPORT_PHONE_RE, ' ').replace(BOUNTY_LINK_RE, ' ');
  return findContactInfo(scrubbed).filter((k) => k === 'phone' || k === 'email' || k === 'link') as ChatContactKind[];
}

/** The kinds a send carries: what the text holds, plus 'attachment' when a photo or file is staged. */
export function chatSendKinds(text: string | null | undefined, hasAttachment = false): ChatContactKind[] {
  const kinds = findChatContactInfo(text);
  return hasAttachment ? [...kinds, 'attachment'] : kinds;
}

const WORDS: Record<ChatContactKind, string> = {
  phone: 'phone number',
  email: 'email address',
  link: 'link',
  attachment: 'photo or file',
};

function listWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "the phone number and email address", or "contact details" when none are known. */
export function listContactKinds(kinds: ChatContactKind[]): string {
  const ordered = KIND_ORDER.filter((k) => kinds.includes(k));
  return ordered.length === 0 ? 'contact details' : `the ${listWords(ordered.map((k) => WORDS[k]))}`;
}

/** True when the kinds are only phone and email (the original rule's wording applies). */
export function isContactOnly(kinds: ChatContactKind[]): boolean {
  return kinds.length > 0 && kinds.every((k) => k === 'phone' || k === 'email');
}

/** "Remove the phone number and email address. …" */
export function describeChatContactBlock(kinds: ChatContactKind[]): string {
  const ordered = KIND_ORDER.filter((k) => kinds.includes(k));
  const opensUp = ordered.length === 0 || isContactOnly(ordered)
    ? 'You can share contact details'
    : 'You can share contact details, links, photos and files';
  return `Remove ${listContactKinds(ordered)} to send this. ${opensUp} once the poster has hired someone and the job's money is held, so the job stays protected.`;
}

/** True when a send failed because of the server's chat contact rule. */
export function isChatContactRefusal(error: unknown): boolean {
  if (!error) return false;
  const e = error as { message?: unknown; details?: unknown; code?: unknown };
  return String(e.message ?? error).includes(CHAT_CONTACT_REFUSAL)
    || (e as { name?: unknown }).name === 'ChatContactBlockedError';
}

/** Kinds the server listed in the refusal's DETAIL ("phone,email,link,attachment"). */
export function kindsFromRefusal(error: unknown): ChatContactKind[] {
  const details = String((error as { details?: unknown } | null)?.details ?? '');
  return details.split(',').map((s) => s.trim())
    .filter((k): k is ChatContactKind => (KIND_ORDER as string[]).includes(k));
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
