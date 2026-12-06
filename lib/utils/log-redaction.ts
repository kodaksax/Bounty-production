/**
 * Scrubs values before they leave the device in a log or error report.
 *
 * Every remote error sink (client_logs via lib/services/monitoring.ts, PostHog
 * `$exception` properties) goes through `redactForLog`, so a caller that hands
 * over a whole response object or a raw error cannot ship a token, a card
 * number, a Stripe secret or an email address with it.
 *
 * Keys are matched by name; strings are matched by shape. Both lists err on
 * the side of removing too much: a log line missing a field is a nuisance, a
 * log line carrying a refresh token is an incident.
 */

const SENSITIVE_KEY =
  /pass(word)?|passcode|secret|token|authorization|auth_header|cookie|api[_-]?key|apikey|jwt|session_?id|card_?number|^number$|cvc|cvv|^exp_(month|year)$|ssn|tax_?id|account_?number|routing|iban|^email$|email_address|^phone|phone_number|date_of_birth|^dob$|id_number|document/i;

const STRING_PATTERNS: Array<[RegExp, string]> = [
  // JWTs (Supabase access/refresh tokens, anon keys)
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[jwt]'],
  // Stripe client secrets carry the intent id plus the secret
  [/\b(pi|seti|pm|cs)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[client_secret]'],
  // Stripe and other API keys
  [/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{8,}/g, '[api_key]'],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, '[api_key]'],
  // Bearer headers that slipped into a message
  [/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]'],
  // Email addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  // Card-number-length digit runs (with optional separators)
  [/\b(?:\d[ -]?){13,19}\b/g, '[number]'],
  // Phone numbers in E.164 or US formats
  [/\+\d{10,15}\b/g, '[phone]'],
  [/\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/g, '[phone]'],
];

const MAX_STRING = 500;
const MAX_DEPTH = 4;
const MAX_ARRAY = 20;
const MAX_KEYS = 40;

// Row ids and correlation ids are what make a log line useful, and their
// digit runs would otherwise read as card or phone numbers.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function redactSegment(segment: string): string {
  let out = segment;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Removes secrets and personal data from a single string. */
export function redactString(value: string, maxLength = MAX_STRING): string {
  const uuids = value.match(UUID) ?? [];
  const out = value
    .split(UUID)
    .map((segment, i) => redactSegment(segment) + (uuids[i] ?? ''))
    .join('');
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}

/**
 * Returns a JSON-safe copy of `value` with sensitive keys replaced by
 * `[redacted]`, sensitive string shapes masked, Error instances flattened to
 * name/message/stack, and size bounded. Never throws.
 */
export function redactForLog(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  try {
    if (value == null) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (depth >= MAX_DEPTH) return '[truncated]';

    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
        ...(value.stack ? { stack: redactString(value.stack, 1500) } : {}),
      };
    }
    if (value instanceof Date) return value.toISOString();

    if (typeof value === 'object') {
      if (seen.has(value as object)) return '[circular]';
      seen.add(value as object);

      if (Array.isArray(value)) {
        return value.slice(0, MAX_ARRAY).map(item => redactForLog(item, depth + 1, seen));
      }

      const out: Record<string, unknown> = {};
      const keys = Object.keys(value as Record<string, unknown>).slice(0, MAX_KEYS);
      for (const key of keys) {
        if (SENSITIVE_KEY.test(key)) {
          out[key] = '[redacted]';
          continue;
        }
        const next = redactForLog((value as Record<string, unknown>)[key], depth + 1, seen);
        if (next !== undefined) out[key] = next;
      }
      return out;
    }
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

/** `redactForLog` for the common case of a metadata record. */
export function redactMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  if (!metadata) return {};
  const out = redactForLog(metadata);
  return out && typeof out === 'object' && !Array.isArray(out)
    ? (out as Record<string, unknown>)
    : {};
}
