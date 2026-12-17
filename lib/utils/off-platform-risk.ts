import { SUPPORT_EMAIL, SUPPORT_PHONE } from '../constants/support';
import { trustSafetyStrings } from '../strings/trust-safety';

export type OffPlatformRisk = 'payment' | 'contact';

const paymentMethod = /\b(?:venmo|paypal|cash\s*app|zelle|apple\s*cash|western\s*union|moneygram|bitcoin|btc|crypto(?:currency)?|wire\s*transfer|bank\s*transfer|gift\s*cards?)\b/i;
const supportedWallet = /\b(?:apple|google)\s*pay\b/i;
const paymentIntent = /\b(?:pay|paid|payment|send|transfer|accept|deposit|charge|settle|refund|tip|use|using)\b/i;
const contactMove = /\b(?:(?:text|call|email|e-mail|whatsapp|telegram|dm)\s+(?:me|us)|(?:message|contact|reach)\s+(?:me|us)\s+(?:on|at|via|outside)|(?:move|take|continue|switch)\b.{0,45}\b(?:off[- ]?(?:platform|app)|outside\s+(?:bounty|the\s+app)|whatsapp|telegram|signal|email|sms|text(?:ing)?)|(?:let'?s|can\s+we)\s+(?:talk|chat)\s+(?:on|via)\s+(?:whatsapp|telegram|signal|email)|(?:my|your)\s+(?:phone\s+number|email\s+address)|(?:send|share|give)\b.{0,25}\b(?:phone\s+number|email|contact\s+details))\b/i;

// Naming another channel ("why have you not messaged me on g mail").
const offAppChannel = /\b(?:message|messaged|messaging|text|texted|texting|email|emailed|emailing|reach|contact|hit\s+me\s+up)\b.{0,20}\b(?:on|via|through|in|at)\s+(?:g\s*mail|e-?mail|whatsapp|telegram|signal|instagram|insta|ig|snapchat|snap|facebook|fb|messenger|kik|google\s+chat|hangouts)\b/i;
// An address written around the filter: "name@gmail . com", "name at gmail dot com".
const obfuscatedEmail = /[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\]|\bat\b)\s*[a-z0-9-]+(?:\s*(?:\.|\(dot\)|\[dot\]|\bdot\b)\s*[a-z0-9-]+)*\s*(?:\.|\(dot\)|\[dot\]|\bdot\b)\s*(?:com|net|org|edu|co|me|us|io)\b/g;
const knownMailHost = /(?:gmail|g\s*mail|yahoo|hotmail|outlook|icloud|aol|proton(?:mail)?|live|msn)/;

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};

/**
 * Finds phone-length runs written partly or wholly in number words
 * ("four two four 5 five ..."). Pure digit runs are left to the digit rule.
 * Returns the clause with each such run replaced, and whether any run was
 * someone other than Bounty support.
 */
function replaceSpelledNumbers(clause: string, supportDigits: string): { text: string; found: boolean } {
  const tokens = clause.match(/[a-z]+|\d+|[^a-z\d]+/g) ?? [];
  let out = '';
  let run = '';
  let digits = '';
  let hasWord = false;
  let found = false;
  const flush = () => {
    if (hasWord && digits.length >= 10 && digits.length <= 15) {
      const support = digits === supportDigits || digits === supportDigits.slice(1);
      if (!support) found = true;
      out += support ? ' official-support ' : ' ';
    } else {
      out += run;
    }
    run = '';
    digits = '';
    hasWord = false;
  };
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      digits += token;
      run += token;
    } else if (Object.prototype.hasOwnProperty.call(NUMBER_WORDS, token)) {
      digits += NUMBER_WORDS[token];
      hasWord = true;
      run += token;
    } else if (run && /^[\s().,/+-]{1,4}$/.test(token)) {
      run += token;
    } else {
      flush();
      out += token;
    }
  }
  flush();
  return { text: out, found };
}

/** Rewrites "name @ gmail dot com" and similar into a plain address so the email rule sees it. */
function canonicalizeObfuscatedEmails(text: string): string {
  return text.replace(obfuscatedEmail, match => {
    if (!match.includes('@') && !knownMailHost.test(match)) return match;
    return match
      .replace(/\s*(?:\(at\)|\[at\]|\bat\b|@)\s*/, '@')
      .replace(/\s*(?:\(dot\)|\[dot\]|\bdot\b|\.)\s*/g, '.')
      .replace(/\s+/g, '');
  });
}

function withoutNegatedInstructions(text: string): string {
  // Remove only safety instructions, not unrelated negations like "don't worry".
  return text
    .replace(/\b(?:don'?t|do\s+not|never|shouldn'?t|should\s+not|won'?t|will\s+not|cannot|can'?t|avoid|stop)\s+(?:(?:ever|please|just)\s+)?(?:(?:want|need|agree)\s+to\s+)?(?:pay|paying|send|sending|share|sharing|give|giving|move|moving|take|taking|use|using|accept|accepting|text|texting|call|calling|email|emailing|contact|contacting|settle|settling|transfer|transferring|communicate|communicating|message|messaging)\b[^,;.!?\n]*/gi, '')
    .replace(/\bno\s+(?:off[- ]platform|external|outside)\s+payments?\b/gi, '');
}

const normalize = (text: string) => text.normalize('NFKC').replace(/[’‘]/g, "'").toLowerCase();
const safetyNotices = new Set(Object.values(trustSafetyStrings).map(normalize));

// A live row can still hold an encrypted envelope before the messaging
// pipeline decrypts it; its key bytes can look like phone numbers. Only an
// envelope whose fields are all encoded data (base64, no spaces) is skipped —
// JSON carrying readable text in those fields is attacker-controlled and is
// still scanned like any other message.
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isBase64(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64.test(value)) return false;
  if (value.endsWith('==')) {
    return BASE64_ALPHABET.indexOf(value[value.length - 3]) % 16 === 0;
  }
  if (value.endsWith('=')) {
    return BASE64_ALPHABET.indexOf(value[value.length - 2]) % 4 === 0;
  }
  return true;
}

function base64ByteLength(value: unknown): number | null {
  if (!isBase64(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function hasBase64ByteLength(value: unknown, byteLength: number): boolean {
  return base64ByteLength(value) === byteLength;
}

function isEncryptedEnvelope(text: string): boolean {
  if (!text.trimStart().startsWith('{')) return false;
  try {
    const payload = JSON.parse(text);
    return payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      typeof payload.version === 'string' &&
      payload.version.startsWith('2.') &&
      isBase64(payload.ciphertext) &&
      hasBase64ByteLength(payload.nonce, 24) &&
      hasBase64ByteLength(payload.senderPublicKey, 32) &&
      (payload.recipientPublicKey === undefined ||
        hasBase64ByteLength(payload.recipientPublicKey, 32)) &&
      (base64ByteLength(payload.ciphertext) ?? 0) >= 16;
  } catch {
    return false;
  }
}

/** Advisory heuristics over local plaintext only; never inspects attachments or calls a service. */
export function detectOffPlatformRisk(plaintext: string): OffPlatformRisk | null {
  if (isEncryptedEnvelope(plaintext)) return null;
  const normalized = normalize(plaintext);
  if (safetyNotices.has(normalized.trim())) return null;
  const scanTexts = [canonicalizeObfuscatedEmails(normalized)];
  if (plaintext.trimStart().startsWith('{')) {
    scanTexts.push(canonicalizeObfuscatedEmails(normalize(plaintext.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))));
  }
  const supportDigits = SUPPORT_PHONE.replace(/\D/g, '');
  const clauses = scanTexts.flatMap(text =>
    text.split(/(?:[.!?]\s+|[;\n]+|,\s+(?:or|and)\s+|\bbut\b|\bhowever\b)/)
  );
  let contact = false;

  for (const raw of clauses) {
    let clause = withoutNegatedInstructions(raw);
    let paymentLink = false;
    clause = clause.replace(/\b(?:https?:\/\/|www\.)[^\s<>]+|\b(?:paypal\.me|venmo\.com|cash\.app|wa\.me|t\.me)\/[^\s<>]+/g, url => {
      const host = url.replace(/^(?:https?:\/\/|www\.)/, '').split('/')[0];
      if (/^(?:www\.)?(?:paypal\.me|venmo\.com|cash\.app)$/.test(host) ||
          (/^(?:www\.)?(?:paypal\.com|zellepay\.com)$/.test(host) &&
            /\/(?:pay|paypalme|send|checkout|transfer)(?:[/?#]|$)/.test(url))) paymentLink = true;
      if (/^(?:www\.)?(?:wa\.me|t\.me|api\.whatsapp\.com)$/.test(host)) contact = true;
      // Reference/portfolio URLs aren't instructions, including words in paths.
      return ' ';
    });
    clause = clause.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/g, email => {
      if (email !== SUPPORT_EMAIL.toLowerCase()) contact = true;
      return email === SUPPORT_EMAIL.toLowerCase() ? ' official-support ' : ' ';
    });
    const spelled = replaceSpelledNumbers(clause, supportDigits);
    if (spelled.found) contact = true;
    clause = spelled.text;
    clause = clause.replace(/(?:\+?\d[\d(). -]{7,}\d)/g, phone => {
      const digits = phone.replace(/\D/g, '');
      if (digits.length >= 10 && digits.length <= 15 &&
          digits !== supportDigits && digits !== supportDigits.slice(1) &&
          !/^\d{4}-\d{2}-\d{2}$/.test(phone)) contact = true;
      return digits === supportDigits || digits === supportDigits.slice(1) ? ' official-support ' : ' ';
    });
    clause = clause.replace(/\b(?:email|e-mail|call|text|contact|reach)\s+(?:(?:me|us)\s+)?(?:(?:at|on|via)\s+)?official-support\b/g, '');
    clause = clause.replace(/\bcash\s+(?:registers?|handling|bookkeeping|management|counting|drawers?)\b/g, 'task-object');
    clause = clause.replace(/\b(?:rather\s+than|instead\s+of|not(?:\s+(?:via|through|using|with))?)\s+(?:venmo|paypal|cash\s*app|zelle|apple\s*cash|crypto|bitcoin)\b/g, '');
    const onPlatform = /\b(?:in|on|through|via|inside|within)\s+(?:the\s+)?bounty(?:\s+app)?\b/.test(clause);
    const protectionExplanation = /\b(?:not\s+protected|unprotected|lose\s+(?:escrow\s+|payment\s+)?protection|(?:cannot|can'?t|doesn'?t|does\s+not)\s+protect|no\s+(?:escrow\s+|payment\s+)?protection)\b/.test(clause);

    if (paymentLink ||
        /(?:^|\s)\$[a-z][a-z0-9_]{2,19}\b/.test(clause) ||
        /\b(?:venmo|paypal|zelle|cash\s*app)\s+(?:me|us)\b/.test(clause) ||
        (paymentMethod.test(clause) &&
          (paymentIntent.test(clause) || /(?:@[\w.-]+|\$[a-z][\w]*|\bmy\b|\bhandle\b)/i.test(clause))) ||
        (supportedWallet.test(clause) && !onPlatform && paymentIntent.test(clause) &&
          /\b(?:me|us|my|outside|directly|off[- ]?(?:platform|app))\b/.test(clause)) ||
        /\b(?:pay|send|give)\s+(?:me|us|you|them)\b.{0,35}\b(?:cash|directly|outside|off[- ]platform)\b/.test(clause) ||
        (!protectionExplanation && /\b(?:pay|payment|paid|settle|settlement|refund|money)\b.{0,45}\b(?:outside\s+(?:bounty|the\s+app)|off[- ]?(?:platform|app)|in\s+cash)\b/.test(clause)) ||
        /\b(?:accept|take)\s+(?:only\s+)?cash\b/.test(clause) ||
        /\bpay\s+(?:(?:me|us|you|them)\s+)?(?:in\s+)?cash\b/.test(clause) ||
        (!protectionExplanation && paymentIntent.test(clause) && /\b(?:outside\s+(?:bounty|the\s+app)|off[- ]?(?:platform|app))\b/.test(clause)) ||
        /\b(?:pay|send)\b.{0,25}\b(?:fee|deposit)\b.{0,30}\b(?:get|receive|start|secure)\b.{0,15}\b(?:job|work|bounty)\b/.test(clause)) {
      return 'payment';
    }
    if (contactMove.test(clause) || offAppChannel.test(clause) ||
        /\b(?:talk|chat|message|communicate|communication|conversation|agreement)\b.{0,45}\b(?:outside\s+(?:bounty|the\s+app)|off[- ]?(?:platform|app))\b/.test(clause)) contact = true;
  }
  return contact ? 'contact' : null;
}

export interface RiskMessage {
  id: string;
  text: string;
  createdAt: string | number;
}

/** One contextual warning per conversation, attached to the newest relevant incoming message. */
export function latestIncomingRisk<T extends RiskMessage>(
  messages: readonly T[],
  isIncoming: (message: T) => boolean,
): { message: T; risk: OffPlatformRisk } | null {
  let latest: { message: T; risk: OffPlatformRisk } | null = null;
  let latestTime = -Infinity;
  for (const message of messages) {
    if (!isIncoming(message)) continue;
    const risk = detectOffPlatformRisk(message.text);
    if (!risk) continue;
    const time = typeof message.createdAt === 'number' ? message.createdAt : Date.parse(message.createdAt);
    const comparableTime = Number.isFinite(time) ? time : 0;
    if (comparableTime >= latestTime) {
      latest = { message, risk };
      latestTime = comparableTime;
    }
  }
  return latest;
}
