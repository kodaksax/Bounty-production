/**
 * Profile rule: no phone numbers, email addresses or links in the public
 * profile fields (about, display name, location, skills).
 *
 * The server enforces it (trigger trg_profiles_contact_in_public_fields,
 * migration 20270101120000): a save that puts one of them into a field that
 * changed is refused with 'profile_contact_info'. This module is the app's
 * copy of the detection, so the editor can explain before saving, and the
 * copy for the server's refusal. Detection is the chat rule's
 * (findChatContactInfo), so Bounty's own support contact and sites are fine.
 */
import { findChatContactInfo, type ChatContactKind } from './chat-contact-rules';

export type ProfileContactKind = Exclude<ChatContactKind, 'attachment'>;
export type ProfileContactField = 'about' | 'display_name' | 'location' | 'skills';

/** The message the server raises (fn_profiles_contact_in_public_fields). */
export const PROFILE_CONTACT_REFUSAL = 'profile_contact_info';

export interface ProfileContactFields {
  about?: string | null;
  display_name?: string | null;
  location?: string | null;
  skills?: string[] | null;
}

export interface ProfileContactFinding {
  fields: ProfileContactField[];
  kinds: ProfileContactKind[];
}

const KIND_ORDER: ProfileContactKind[] = ['phone', 'email', 'link'];
const KIND_WORDS: Record<ProfileContactKind, string> = { phone: 'phone number', email: 'email address', link: 'link' };
const FIELD_WORDS: Record<ProfileContactField, string> = {
  about: 'bio',
  display_name: 'name',
  location: 'location',
  skills: 'skills',
};

function listWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** Which public fields hold a phone, email or link. Each skill is read on its own. */
export function findProfileContactInfo(values: ProfileContactFields): ProfileContactFinding {
  const fields: ProfileContactField[] = [];
  const kinds = new Set<ProfileContactKind>();
  const add = (field: ProfileContactField, found: ChatContactKind[]) => {
    const usable = found.filter((k): k is ProfileContactKind => k !== 'attachment');
    if (usable.length === 0) return;
    fields.push(field);
    usable.forEach((k) => kinds.add(k));
  };
  add('about', findChatContactInfo(values.about));
  add('display_name', findChatContactInfo(values.display_name));
  add('location', findChatContactInfo(values.location));
  add('skills', (values.skills ?? []).flatMap((s) => findChatContactInfo(s)));
  return { fields, kinds: KIND_ORDER.filter((k) => kinds.has(k)) };
}

/** "Remove the phone number from your bio to save. …" */
export function describeProfileContactBlock(kinds: ProfileContactKind[], fields: ProfileContactField[] = []): string {
  const ordered = KIND_ORDER.filter((k) => kinds.includes(k));
  const what = ordered.length === 0 ? 'contact details' : `the ${listWords(ordered.map((k) => KIND_WORDS[k]))}`;
  const where = fields.length === 0 ? 'your profile' : `your ${listWords(fields.map((f) => FIELD_WORDS[f]))}`;
  return `Remove ${what} from ${where} to save. Contact details are shared in chat once a job is hired and its money is held, so every job stays protected.`;
}

/** True when a save failed because of the server's profile contact rule. */
export function isProfileContactRefusal(error: unknown): boolean {
  if (!error) return false;
  const e = error as { message?: unknown };
  return String(e.message ?? error).includes(PROFILE_CONTACT_REFUSAL);
}

/** The server's refusal as editor copy: kinds from DETAIL, fields from HINT. */
export function describeProfileContactRefusal(error: unknown): string {
  const e = (error ?? {}) as { details?: unknown; detail?: unknown; hint?: unknown };
  const kinds = String(e.details ?? e.detail ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter((k): k is ProfileContactKind => (KIND_ORDER as string[]).includes(k));
  const fields = String(e.hint ?? '')
    .split(',')
    .map((f) => f.trim())
    .filter((f): f is ProfileContactField => f in FIELD_WORDS);
  return describeProfileContactBlock(kinds, fields);
}
