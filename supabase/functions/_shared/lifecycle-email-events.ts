// The two product events Resend automations listen for: `user.signed_up`
// starts a series and `bounty.posted` ends it (see
// 20261228180000_lifecycle_email_events.sql and the lifecycle-email-events
// function).
//
// Pure module (no Deno APIs) so jest can pin what leaves the database.

export const SIGNED_UP_EVENT = 'user.signed_up';
export const BOUNTY_POSTED_EVENT = 'bounty.posted';

export type Region = 'dmv' | 'outside' | 'unknown';

/**
 * Coarse region from a ZIP code; the ZIP itself is never sent. DC, Maryland and
 * Virginia are ZIP prefixes 200-246. A missing or malformed ZIP is `unknown`,
 * not `outside`: most accounts have none.
 */
export function regionFromZip(zip: unknown): Region {
  const match = typeof zip === 'string' ? /^(\d{3})\d{2}(-\d{4})?$/.exec(zip.trim()) : null;
  if (!match) return 'unknown';
  const prefix = Number(match[1]);
  return prefix >= 200 && prefix <= 246 ? 'dmv' : 'outside';
}

const NOT_A_FIRST_NAME = new Set(['the', 'mr', 'mrs', 'ms', 'miss', 'dr']);

/**
 * The greeting name: the first word of the person's name, or nothing when it
 * does not look like one (handles, initials, titles). Only the first word is
 * ever returned, so a surname never reaches the email provider.
 */
export function firstNameFrom(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const word = candidate.trim().split(/[\s,]+/)[0] ?? '';
    if (!/^\p{L}[\p{L}'’-]{1,29}$/u.test(word)) continue;
    if (NOT_A_FIRST_NAME.has(word.toLowerCase())) continue;
    return word.charAt(0).toUpperCase() + word.slice(1);
  }
  return undefined;
}

export interface RecipientState {
  email: string | null | undefined;
  isInternal: boolean;
  isDeleted: boolean;
  isRestricted: boolean;
  optedOutOfMarketing: boolean;
  hasPosted: boolean;
}

/**
 * Why an event must not be sent, or null to send it. Marketing opt-out and
 * "already posted" stop a series from starting; they do not stop
 * `bounty.posted`, which only ends one.
 */
export function skipReason(eventName: string, state: RecipientState): string | null {
  if (!state.email) return 'no_email';
  if (state.isDeleted) return 'deleted';
  if (state.isInternal) return 'internal';
  if (eventName !== SIGNED_UP_EVENT) return null;
  if (state.isRestricted) return 'restricted';
  if (state.optedOutOfMarketing) return 'opted_out';
  if (state.hasPosted) return 'already_posted';
  return null;
}
