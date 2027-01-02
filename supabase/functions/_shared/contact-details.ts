// Contact details written into free text, including the disguised forms people
// use to slip past a plain email/phone check:
//
//   name@gmail . com        name at gmail dot com        name (at) yahoo (dot) com
//   four four three 9 two 9 17 25   (number words mixed with digits)
//   "message me on g mail"  (a webmail account named as the place to talk)
//
// Seen in production on 2026-12-15: a poster sent "<handle>@gmail . com" to
// seven applicants and then a phone number written as words and digits. The
// app's chat warning (lib/utils/off-platform-risk.ts) only matched contiguous
// emails and digit runs, so none of it was flagged on either side.
//
// Pure and dependency-free: the app imports it from lib/utils/off-platform-risk
// and the moderation-sweep edge function imports it to raise founder alerts.
// It never decides anything by itself; callers use it to warn or to alert.

export type ContactDetailKind = 'email' | 'phone' | 'webmail';

/** Bounty's own support contacts. Mirrors lib/constants/support.ts (a unit test keeps them equal). */
export const OFFICIAL_SUPPORT_EMAIL = 'support@bountyfinder.app';
export const OFFICIAL_SUPPORT_PHONE_DIGITS = '19493700909';

// Webmail providers. Only names that are not ordinary English words, so
// "send it to me" or "live in Irvine" can never read as an email account.
const WEBMAIL = String.raw`(?:g\s?mail|google\s?mail|yahoo|ymail|hotmail|icloud|aol|proton\s?mail|gmx|zoho)`;
// After an "@" a wider set is unambiguous.
const AT_WEBMAIL = String.raw`(?:${WEBMAIL}|outlook|proton|msn)`;
const COMMON_TLD = String.raw`(?:com|net|org|edu|gov|io|co|us|me|info|biz|app|uk|ca)`;

// local part, then "@" or a spelled "at", then a domain word, then "." or a
// spelled "dot", then a TLD. Spaces are allowed around every separator.
const SPACED_EMAIL = new RegExp(
  String.raw`[a-z0-9][a-z0-9._%+-]{1,63}\s*(?:@|\(\s*at\s*\)|\[\s*at\s*\]|\{\s*at\s*\}|\s+at\s+)\s*([a-z0-9][a-z0-9-]{1,62})\s*(?:\.|\(\s*dot\s*\)|\[\s*dot\s*\]|\{\s*dot\s*\}|\s+dot\s+)\s*${COMMON_TLD}\b`,
  'gi',
);
// "name@gmail" with the domain ending left off.
const BARE_WEBMAIL_EMAIL = new RegExp(String.raw`[a-z0-9][a-z0-9._%+-]{1,63}\s*@\s*${AT_WEBMAIL}\b`, 'i');
const WEBMAIL_DOMAIN = new RegExp(String.raw`^${WEBMAIL}$`);
// "add @gmail.com to my profile name": the address with its handle left to the reader.
const HANDLELESS_WEBMAIL = new RegExp(String.raw`(?:^|[\s(\[{"'])@\s*${AT_WEBMAIL}\s*(?:\.|\bdot\b)\s*com\b`, 'i');
// A webmail account named as the place to continue the conversation.
const WEBMAIL_AS_CHANNEL = new RegExp(
  String.raw`\b(?:message|messaged|messaging|email|emailed|emailing|e-mail|mail|mailed|text|texted|contact|contacted|reach|reached|hit|write|wrote|dm|dmed|send|sent|talk|chat|find|add)\b[^.!?\n]{0,30}\b(?:on|at|via|through|thru|to|in|over)\s+(?:my\s+)?${WEBMAIL}\b(?!\s*(?:account|password|app|settings|inbox|calendar|drive|login|sign[\s-]?in)\b)` +
  String.raw`|\bmy\s+${WEBMAIL}\s+(?:is|address|handle|id)\b`,
  'i',
);

/**
 * Digits typed as look-alikes that NFKC leaves alone (20261225120000): keycap
 * emoji ("4" + U+FE0F + U+20E3, shown as a digit in a box), dingbat circled
 * digits, the "keycap ten" emoji and Arabic-Indic digits. A Dec 24 chat
 * message gave a phone number as ten keycap emoji and passed every check,
 * because the emoji parts split the digits apart. Call it after NFKC. Shared
 * with lib/utils/application-message-rules.ts and the SQL detector.
 */
export function foldDigitLookalikes(text: string): string {
  return String(text ?? '')
    .replace(/[\uFE0E\uFE0F\u20E3]/g, '')
    .replace(/\u{1F51F}/gu, '10')
    .replace(/[\u2776-\u2793]/g, (c) => {
      const n = ((c.charCodeAt(0) - 0x2776) % 10) + 1;
      return String(n);
    })
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    // Double circled and negative circled digits (20270102110000).
    .replace(/\u24FE/g, '10')
    .replace(/[\u24EB-\u24F4]/g, (c) => String(c.charCodeAt(0) - 0x24eb + 11))
    .replace(/[\u24F5-\u24FD]/g, (c) => String(c.charCodeAt(0) - 0x24f5 + 1))
    .replace(/\u24FF/g, '0');
}

/**
 * Characters that draw nothing: soft hyphen, combining grapheme joiner, Arabic
 * letter mark, Hangul fillers, Khmer and Mongolian format marks, zero-width
 * spaces and joiners, direction marks and embeddings, word joiner and
 * invisible operators, variation selectors, byte-order mark. Kept in step
 * with the SQL detector (20261231120000).
 */
const INVISIBLE_CHARS = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

/** Removes characters that draw nothing (see INVISIBLE_CHARS). Call it after NFKC. */
export function stripInvisibleChars(text: string): string {
  return String(text ?? '').replace(INVISIBLE_CHARS, '');
}

/**
 * Spacing for contact detection (20261231120000): removes characters that
 * draw nothing and turns every run of whitespace (line breaks, tabs,
 * no-break and other Unicode spaces) into one space, so text laid out over
 * several lines reads the same as on one line. Call it after NFKC and
 * foldDigitLookalikes. Shared with lib/utils/application-message-rules.ts and
 * the SQL detector.
 */
export function foldContactSpacing(text: string): string {
  return stripInvisibleChars(text).replace(/[\s\u0085]+/g, ' ');
}

// A phone number split into parts (20261227120000). On Dec 26 an account sent
// nine keycap digits, the word "and", then the last digit, and every check let
// it through because each one wants the ten digits in one run. Two to four
// digit groups count as one number when only short joiners sit between them:
// "and", "n", "then", "plus", or up to six spaces and symbols (",", "&", "/",
// "+", an emoji). To keep everyday messages allowed, the joined digits must
// read as a US number (10 digits, or 11 starting with 1; area code and
// exchange start 2-9), one group has 3 or more digits, and no group is money
// ("$1500"), a percent, a decimal or comma-grouped number ("1,500", "2.5"), a
// year (1900-2099), or one of two ZIP codes ("92627 and 92660").
const SPLIT_PHONE_CONNECTOR = /(^|[^a-z])(?:and|n|then|plus)(?=$|[^a-z])/;
const SPLIT_PHONE_JOINER_REST = /^[^\p{L}\p{N}]{0,6}$/u;

function isSplitPhoneJoiner(sep: string): boolean {
  const length = [...sep].length; // code points, like the database's length()
  if (length === 0 || length > 12) return false;
  return SPLIT_PHONE_JOINER_REST.test(sep.replace(SPLIT_PHONE_CONNECTOR, '$1'));
}

function looksLikeSplitUsPhone(groups: string[]): boolean {
  if (groups.length < 2) return false;
  const digits = groups.join('');
  const us = digits.length === 10 ? /^[2-9]\d\d[2-9]/.test(digits)
    : digits.length === 11 ? /^1[2-9]\d\d[2-9]/.test(digits) : false;
  if (!us) return false;
  if (!groups.some((g) => g.length >= 3)) return false;
  if (groups.length === 2 && groups.every((g) => g.length === 5)) return false; // two ZIP codes
  return true;
}

/**
 * True when `text` (already folded and lower-cased) holds a US phone number
 * split into 2 to 4 digit groups. Shared by findContactDetails here and
 * findContactInfo in lib/utils/application-message-rules.ts; the database
 * mirror is in fn_application_contact_info_kinds.
 */
export function hasSplitPhone(text: string): boolean {
  const tokens = String(text ?? '').toLowerCase().match(/\d+|\D+/g) ?? [];
  // A group that is money, a percent, a decimal, comma-grouped or a year
  // can't be part of a split phone number.
  const usable = (i: number): boolean => {
    const g = tokens[i];
    if (!/^\d+$/.test(g)) return false;
    const before = tokens[i - 1] ?? '';
    const after = tokens[i + 1] ?? '';
    if (/[$£€¥]\s?$/.test(before)) return false;
    if (/^\s?%/.test(after)) return false;
    if ((before === '.' || before === ',') && i >= 2) return false;
    if ((after === '.' || after === ',') && i + 2 < tokens.length) return false;
    if (/^(?:19|20)\d\d$/.test(g)) return false;
    return true;
  };
  for (let i = 0; i < tokens.length; i++) {
    if (!usable(i)) continue;
    const groups = [tokens[i]];
    for (let j = i + 2; j < tokens.length && groups.length < 4; j += 2) {
      if (!isSplitPhoneJoiner(tokens[j - 1]) || !usable(j)) break;
      groups.push(tokens[j]);
      if (looksLikeSplitUsPhone(groups)) return true;
    }
  }
  return false;
}

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', for: '4', five: '5',
  six: '6', seven: '7', eight: '8', ate: '8', nine: '9',
};
// "for" and "ate" are common homophones in disguised numbers but also ordinary
// words, so they only count inside a run that already has other digits.
const WEAK_NUMBER_WORDS = new Set(['for', 'ate', 'oh']);
// Two-digit words (20261223120000): "eighty" is 80, "eighty one" or
// "eighty-one" is 81, "twelve" is 12. The LA poster's Dec 22 message ended
// "… 8 40 eighty", which read as 9 digits without them.
const TENS_WORDS: Record<string, string> = {
  twenty: '2', thirty: '3', forty: '4', fourty: '4', fifty: '5',
  sixty: '6', seventy: '7', eighty: '8', ninety: '9', ninty: '9',
};
const TEEN_WORDS: Record<string, string> = {
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14',
  fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
};
const ONES_WORDS: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const TENS_RE = Object.keys(TENS_WORDS).join('|');
const ONES_RE = Object.keys(ONES_WORDS).join('|');
const TEENS_RE = Object.keys(TEEN_WORDS).join('|');

/** Turns "eighty one", "eighty-one", "eighty" and "twelve" into digits. */
function twoDigitWords(text: string): string {
  return text
    .replace(new RegExp(`\\b(${TENS_RE})[\\s-]+(${ONES_RE})\\b`, 'gi'), (_m, t: string, o: string) =>
      ` ${TENS_WORDS[t.toLowerCase()]}${ONES_WORDS[o.toLowerCase()]} `)
    .replace(new RegExp(`\\b(${TENS_RE})\\b`, 'gi'), (w) => ` ${TENS_WORDS[w.toLowerCase()]}0 `)
    .replace(new RegExp(`\\b(${TEENS_RE})\\b`, 'gi'), (w) => ` ${TEEN_WORDS[w.toLowerCase()]} `);
}
const SEPARATOR = /^[\s\-–—.,()/+*_|:]+$/;

// `text` is already lower-cased, so a plain split removes the support address
// without building a regular expression from a string.
function stripOfficial(text: string): string {
  return text
    .split(OFFICIAL_SUPPORT_EMAIL)
    .join(' ')
    .replace(/\+?1?[\s(.-]*949[\s).-]*370[\s.-]*0909/g, ' ');
}

/** Phone numbers written with any mix of digits and number words, split by spaces or punctuation. */
function hasPhone(text: string): boolean {
  // Split "4four3" into "4 four 3" so mixed tokens are seen.
  // Split first, so a two-digit word glued to a digit ("5fourty", 20261228120000)
  // is still read as a word.
  const spaced = twoDigitWords(text.replace(/(\d)([a-z])/gi, '$1 $2').replace(/([a-z])(\d)/gi, '$1 $2'));
  const tokens = spaced.split(/([a-z]+|\d+)/i);
  let digits = '';
  let words = 0;
  let strongWords = 0;
  const flush = (): boolean => {
    const found = digits.length >= 10 && digits.length <= 15 &&
      !(words > 0 && strongWords === 0) && // a run of only "for"/"ate"/"oh" is ordinary text
      digits !== OFFICIAL_SUPPORT_PHONE_DIGITS && digits !== OFFICIAL_SUPPORT_PHONE_DIGITS.slice(1);
    digits = '';
    words = 0;
    strongWords = 0;
    return found;
  };
  for (const token of tokens) {
    if (token === '') continue;
    if (/^\d+$/.test(token)) {
      digits += token;
      continue;
    }
    const lower = token.toLowerCase();
    if (/^[a-z]+$/.test(lower)) {
      const digit = NUMBER_WORDS[lower];
      if (digit !== undefined && (!WEAK_NUMBER_WORDS.has(lower) || digits.length > 0)) {
        digits += digit;
        words += 1;
        if (!WEAK_NUMBER_WORDS.has(lower)) strongWords += 1;
        continue;
      }
      if (flush()) return true;
      continue;
    }
    if (SEPARATOR.test(token)) continue;
    if (flush()) return true;
  }
  return flush();
}

function isDateLike(text: string): boolean {
  return /^\s*\d{4}-\d{2}-\d{2}\s*$/.test(text);
}

/**
 * The kinds of contact details found in `text`, plain or disguised. Bounty's own
 * support email and phone are ignored. Returns an empty array when none.
 */
export function findContactDetails(text: string): ContactDetailKind[] {
  if (!text) return [];
  const normalized = stripOfficial(stripInvisibleChars(foldDigitLookalikes(text.normalize('NFKC'))).replace(/[’‘]/g, "'").toLowerCase())
    // Links are judged elsewhere; their path digits are not phone numbers.
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/g, ' ');
  const kinds = new Set<ContactDetailKind>();

  for (const match of normalized.matchAll(SPACED_EMAIL)) {
    const whole = match[0];
    const domain = (match[1] ?? '').replace(/\s+/g, '');
    // A plain " at " needs more proof than "@": either a webmail domain or a
    // spelled "dot". Otherwise "I'll be at home. Me and my wife…" would match.
    const plainAt = !whole.includes('@') && !/[([{]\s*at/.test(whole);
    const spelledDot = /\bdot\b|[([{]\s*dot/.test(whole);
    if (plainAt && !spelledDot && !WEBMAIL_DOMAIN.test(domain)) continue;
    kinds.add('email');
  }
  if (BARE_WEBMAIL_EMAIL.test(normalized) || HANDLELESS_WEBMAIL.test(normalized)) kinds.add('email');
  if (WEBMAIL_AS_CHANNEL.test(normalized)) kinds.add('webmail');
  if (!isDateLike(normalized) && (hasPhone(normalized) || hasSplitPhone(normalized))) kinds.add('phone');

  return [...kinds];
}

// ─── A number sent in small pieces (20270102110000) ─────────────────────────
// Mirrors fn_contact_number_only_digits and fn_chat_number_pieces_phone.

const PIECE_ONES: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const PIECE_ONES_RE = new RegExp(`\\b(${Object.keys(PIECE_ONES).join('|')})\\b`, 'g');

/**
 * The digits of a message that is only a number (digits, look-alike digits,
 * number words, spaces and punctuation), or null when it says anything else.
 */
export function numberOnlyDigits(text: string | null | undefined): string | null {
  if (!text || !text.trim()) return null;
  let v = foldDigitLookalikes(String(text).normalize('NFKC').replace(/[\u200B-\u200F\u2028\u2029\u2060\uFEFF\u00AD]/g, ''))
    .toLowerCase()
    .replace(/(\d)([a-z])/g, '$1 $2')
    .replace(/([a-z])(\d)/g, '$1 $2');
  v = twoDigitWords(v).replace(PIECE_ONES_RE, (w) => PIECE_ONES[w]);
  if (/\p{L}/u.test(v)) return null;
  const digits = v.replace(/\D/g, '');
  return digits === '' ? null : digits;
}

/** How far back, and how many of the sender's messages, the pieces rule reads. */
export const NUMBER_PIECES_WINDOW_MS = 60 * 60_000;
export const NUMBER_PIECES_MESSAGES = 20;

/**
 * True when `current` (a number-only message's digits), after the digits of
 * the sender's earlier number-only messages (oldest first), ends a US phone
 * number: 10 digits, or 11 starting with 1, area code and exchange 2-9. At
 * least one earlier piece must be involved.
 */
export function numberPiecesCompletePhone(earlier: string[], current: string | null): boolean {
  if (!current || current.length > 11) return false;
  let tail = current;
  for (let i = earlier.length - 1; i >= 0; i--) {
    tail = earlier[i] + tail;
    if (tail.length > 11) return false;
    if ((tail.length === 10 && /^[2-9]\d\d[2-9]/.test(tail)) || (tail.length === 11 && /^1[2-9]\d\d[2-9]/.test(tail))) {
      return true;
    }
  }
  return false;
}
