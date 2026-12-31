/**
 * Rules for the message a hunter sends with an offer (bounty_requests.message),
 * before anyone is hired (GitHub #1078):
 *
 *  - at most APPLICATION_MESSAGE_MAX_LENGTH characters;
 *  - no phone numbers, email addresses or website links, so nobody is taken
 *    off Bounty before the poster has chosen them.
 *
 * The server enforces the same rules (a CHECK constraint and the
 * a01_bounty_requests_message_rules trigger, migration 20261207120000), with
 * fn_application_contact_info_kinds mirroring findContactInfo below. Both are
 * tested against __tests__/fixtures/application-contact-cases.json, so change
 * the two together.
 *
 * This applies to the offer message. Chat has its own rule built on
 * findContactInfo (chat-contact-rules.ts, migration 20261218130000): phone
 * numbers and emails are refused until a hired job's money is held.
 *
 * Nothing here strips or rewrites what the hunter typed: it reports what has
 * to be removed, and the hunter removes it.
 */
import { foldContactSpacing, foldDigitLookalikes, hasSplitPhone } from '../../supabase/functions/_shared/contact-details';

export const APPLICATION_MESSAGE_MAX_LENGTH = 1000;

/** Set on bountyRequestService.create's failure result when the message broke a rule. */
export const APPLICATION_MESSAGE_INVALID_CODE = 'application_message_invalid';

export type ContactInfoKind = 'phone' | 'email' | 'link';

const KIND_ORDER: ContactInfoKind[] = ['phone', 'email', 'link'];

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};

/** "twenty" to "ninety" (and the common misspellings "fourty" and "ninty"): the first of their two digits. */
const TENS_WORDS: Record<string, string> = {
  twenty: '2', thirty: '3', forty: '4', fourty: '4', fifty: '5',
  sixty: '6', seventy: '7', eighty: '8', ninety: '9', ninty: '9',
};
/** "ten" to "nineteen": two digits each. */
const TEEN_WORDS: Record<string, string> = {
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14',
  fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
};
const TENS_RE = Object.keys(TENS_WORDS).join('|');
const TEENS_RE = Object.keys(TEEN_WORDS).join('|');

/**
 * Top-level domains treated as a link without http:// or www.
 *
 * STRONG ones count typed in lower case or with a capital first letter
 * ("site.com", "MyWork.Com") but not in ALL CAPS: "ASP.NET", "VB.NET",
 * "Socket.IO" are technology names, not addresses (#1078 review). WORD ones
 * are also ordinary words, so "done.Me and my brother" (a missed space
 * before a new sentence) is not a link: they count only in lower case.
 */
const STRONG_TLDS = 'com|net|org|io|ly|gg|xyz|biz';
/** STRONG_TLDS as lower case or Capitalized, for a case-sensitive match: "com|Com|net|Net|…". */
const STRONG_TLDS_CASED = STRONG_TLDS.split('|')
  .flatMap((t) => [t, t[0].toUpperCase() + t.slice(1)])
  .join('|');
const WORD_TLDS = 'co|app|me|info|us|tv|link|site|online|shop|store|dev|edu|gov|page|website|blog|tech';
/** Shorteners whose TLD is not in the list above. */
const SHORTENER_HOSTS = 'goo\\.gl|is\\.gd|v\\.gd|linktr\\.ee|t\\.me|wa\\.me';
const EMAIL_PROVIDERS = 'gmail|yahoo|hotmail|outlook|icloud|aol|protonmail|proton';

/** Accepted digit-group shapes for a 10- or 11-digit phone number. */
const PHONE_SHAPES = new Set(['10', '11', '3,3,4', '1,3,3,4', '3,7', '1,3,7', '6,4', '1,10']);

/**
 * Folds look-alike characters (NFKC: full-width digits, ＠; foldDigitLookalikes:
 * keycap emoji and other look-alike digits), drops characters that draw
 * nothing and turns any whitespace into one space (foldContactSpacing), and undoes the usual disguises: spelled-out digits, "(at)",
 * "[dot]", "name at site dot com", "site . com". Keeps letter case (see
 * WORD_TLDS); callers lower-case it for everything else.
 */
export function normalizeForContactScan(text: string): string {
  // foldContactSpacing (20261231120000): line breaks and other spacing read as one space.
  let s = foldContactSpacing(foldDigitLookalikes(String(text ?? '').normalize('NFKC')));
  s = s.replace(/[\u200b-\u200d\u2060\ufeff]/g, '');
  s = s.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/gi, (w) => NUMBER_WORDS[w.toLowerCase()]);
  s = s.replace(/\s*[[({<]\s*(?:at|@)\s*[\])}>]\s*/gi, '@');
  s = s.replace(/\s*[[({<]\s*(?:dot|\.)\s*[\])}>]\s*/gi, '.');
  s = s.replace(/\s+dot\s+/gi, '.');
  // "john at gmail.com" (after "dot" became "."); not "worked at amazon.com", a link.
  s = s.replace(new RegExp(`\\s+at\\s+(?=(?:${EMAIL_PROVIDERS})\\.)`, 'gi'), '@');
  // "example . com" (spaces on both sides), and "example .com" with the TLD
  // in lower case. Never "by 5. Net cost" or "I know .NET well".
  s = s.replace(/\s+\.\s+(?=(?:com|net|org)\b)/gi, '.');
  s = s.replace(/\s+\.(?=(?:com|net|org)\b)/g, '.');
  s = s.replace(/([a-z0-9._%+-])\s*@\s*([a-z0-9])/gi, '$1@$2');
  return s;
}

function hasPhone(s: string): boolean {
  const runs = s.match(/\+?\d(?:[ \t().-]{0,3}\d)*/g) ?? [];
  for (const run of runs) {
    const groups = run.split(/\D+/).filter(Boolean);
    const digits = groups.join('');
    if (run.startsWith('+') && digits.length >= 8 && digits.length <= 15) return true;
    const usLength = digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
    if (!usLength) continue;
    const shape = groups.map((g) => g.length).join(',');
    if (PHONE_SHAPES.has(shape) || groups.every((g) => g.length === 1)) return true;
  }
  // A 7-digit local number only when the text says it is one ("text me 547-5892").
  return /\b(?:call|text|phone|cell|mobile|my number|number is)\b[^0-9]{0,15}\d{3}[-. ]\d{4}(?!\d)/.test(s);
}

/**
 * A phone number spelled partly in words and split any way, e.g.
 * "four one zero 5 five 5 01 99" (groups 1,1,1,1,1,1,2,2, which the shape
 * list above does not know). Only runs with at least one number word count,
 * so "sizes 10 12 14 16 18" stays allowed. `raw` is the text before
 * normalizeForContactScan turns the words into digits.
 *
 * Two-digit words count for two digits (20261223120000): "eighty" is 80,
 * "eighty one" or "eighty-one" is 81, "twelve" is 12. The LA poster's Dec 22
 * message ended "… 8 40 eighty", which read as 8 digits without them.
 * Words glued to digits (20261228120000): on Dec 28 she wrote "…5fourty
 * eighty", and "fourty" was not read as a word.
 */
function hasSpelledPhone(raw: string): boolean {
  let t = foldContactSpacing(foldDigitLookalikes(String(raw ?? '').normalize('NFKC'))).toLowerCase();
  // A digit glued to a word, "5fourty" or "four9" (20261228120000): split them
  // so the word is read as a number word. Runs need a number word to count, so
  // "2x4" or "5pm" stays allowed.
  t = t.replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2');
  t = t.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => `#${NUMBER_WORDS[w]}`);
  t = t.replace(new RegExp(`\\b(${TENS_RE})[ \\t-]+#([1-9])(?!\\d)`, 'g'), (_m, tens: string, one: string) => `#${TENS_WORDS[tens]}${one}`);
  t = t.replace(new RegExp(`\\b(${TENS_RE})\\b`, 'g'), (w) => `#${TENS_WORDS[w]}0`);
  t = t.replace(new RegExp(`\\b(${TEENS_RE})\\b`, 'g'), (w) => `#${TEEN_WORDS[w]}`);
  const runs = t.match(/#?\d(?:[ \t().,-]{0,3}#?\d)*/g) ?? [];
  return runs.some((run) => {
    if (!run.includes('#')) return false;
    const digits = run.replace(/\D/g, '');
    return digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
  });
}

function hasEmail(s: string): boolean {
  return (
    /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/.test(s) ||
    new RegExp(`[a-z0-9._%+-]+@(?:${EMAIL_PROVIDERS})\\b`).test(s)
  );
}

/** `cased` is the normalized text with its letter case kept. */
function hasLink(cased: string): boolean {
  // Emails are reported as emails, not also as links.
  const c = cased.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+/gi, ' ');
  const s = c.toLowerCase();
  return (
    /(?:https?:\/\/|www\.)\S+/.test(s) ||
    // Case-sensitive: a lower-case or Capitalized TLD, never ALL CAPS ("ASP.NET").
    new RegExp(`(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.(?:${STRONG_TLDS_CASED})\\b`).test(c) ||
    // Case-sensitive on purpose: the TLD itself typed in lower case.
    new RegExp(`(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.(?:${WORD_TLDS})\\b`).test(c) ||
    new RegExp(`(?:^|[^a-z0-9_])(?:${SHORTENER_HOSTS})\\b`).test(s)
  );
}

/** Which kinds of contact details the text contains, in a fixed order. Empty when none. */
export function findContactInfo(text: string | null | undefined): ContactInfoKind[] {
  if (!text || !text.trim()) return [];
  const cased = normalizeForContactScan(text);
  const s = cased.toLowerCase();
  const found = new Set<ContactInfoKind>();
  if (hasPhone(s) || hasSpelledPhone(text) || hasSplitPhone(s)) found.add('phone');
  if (hasEmail(s)) found.add('email');
  if (hasLink(cased)) found.add('link');
  return KIND_ORDER.filter((k) => found.has(k));
}

const KIND_WORDS: Record<ContactInfoKind, string> = {
  phone: 'phone number',
  email: 'email address',
  link: 'website link',
};

function listWords(kinds: ContactInfoKind[]): string {
  const words = kinds.map((k) => `the ${KIND_WORDS[k]}`);
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "Remove the phone number and email address from your message. …" */
export function describeContactInfo(kinds: ContactInfoKind[]): string {
  const ordered = KIND_ORDER.filter((k) => kinds.includes(k));
  if (ordered.length === 0) return '';
  return `Remove ${listWords(ordered)} from your message. You can share contact details once the poster chooses you.`;
}

export function describeTooLong(length: number): string {
  const over = length - APPLICATION_MESSAGE_MAX_LENGTH;
  return `Your message is ${over.toLocaleString('en-US')} ${over === 1 ? 'character' : 'characters'} too long. Keep it to ${APPLICATION_MESSAGE_MAX_LENGTH.toLocaleString('en-US')}.`;
}

/**
 * Characters as the server counts them (char_length: code points), so an
 * emoji is one character, not the two UTF-16 units String.length gives.
 */
export function messageLength(text: string | null | undefined): number {
  return Array.from(text ?? '').length;
}

export type ApplicationMessageCheck =
  | { ok: true }
  | { ok: false; reason: 'too_long'; message: string }
  | { ok: false; reason: 'contact_info'; kinds: ContactInfoKind[]; message: string };

/**
 * The check both apply screens and bountyRequestService.create run before
 * sending. Length is counted on the text as sent (trimmed), the same as
 * char_length() on the server.
 */
export function checkApplicationMessage(text: string | null | undefined): ApplicationMessageCheck {
  const trimmed = (text ?? '').trim();
  const length = messageLength(trimmed);
  if (length > APPLICATION_MESSAGE_MAX_LENGTH) {
    return { ok: false, reason: 'too_long', message: describeTooLong(length) };
  }
  const kinds = findContactInfo(trimmed);
  if (kinds.length > 0) return { ok: false, reason: 'contact_info', kinds, message: describeContactInfo(kinds) };
  return { ok: true };
}

/** "0 / 1,000" */
export function formatMessageCounter(length: number): string {
  return `${length.toLocaleString('en-US')} / ${APPLICATION_MESSAGE_MAX_LENGTH.toLocaleString('en-US')}`;
}

/**
 * Turns the server's refusal (the trigger or the length CHECK) into the same
 * copy the client check gives. Null when the error is something else.
 */
export function describeServerMessageRefusal(error: {
  message?: string | null;
  details?: string | null;
  hint?: string | null;
} | null | undefined): string | null {
  if (!error) return null;
  const text = `${error.message ?? ''} ${error.details ?? ''}`;
  if (/application_message_contact_info/.test(text)) {
    const kinds = String(error.details ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter((k): k is ContactInfoKind => (KIND_ORDER as string[]).includes(k));
    return kinds.length > 0 ? describeContactInfo(kinds) : (error.hint || describeContactInfo(['phone', 'email', 'link']));
  }
  if (/bounty_requests_message_length|application_message_too_long/.test(text)) {
    return `Your message is too long. Keep it to ${APPLICATION_MESSAGE_MAX_LENGTH.toLocaleString('en-US')} characters.`;
  }
  return null;
}
