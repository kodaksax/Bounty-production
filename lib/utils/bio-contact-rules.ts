/**
 * Bio rule: no phone numbers, email addresses or links in a profile bio.
 *
 * Detection is the chat rule's (findChatContactInfo), so a bio and a message
 * are read the same way, disguises included. Unlike chat, it never opens up:
 * a bio is public, so there is no job whose held money would allow it.
 *
 * The server enforces the same rule (trigger a01_profiles_bio_contact_info,
 * migration 20270101120000); this lets the editors explain before saving.
 */
import { findChatContactInfo, kindsFromRefusal, listContactKinds, type ChatContactKind } from './chat-contact-rules';

/** The message the server raises (fn_profiles_bio_contact_info). */
export const BIO_CONTACT_REFUSAL = 'profile_bio_contact_info';

/** "Remove the phone number and email address from your bio. …" */
export function describeBioContactBlock(kinds: ChatContactKind[]): string {
  return `Remove ${listContactKinds(kinds)} from your bio. To keep everyone safe, bios can't include contact details or links.`;
}

/** What to tell someone whose bio breaks the rule; null when the bio is fine. */
export function checkBio(bio: string | null | undefined): string | null {
  const kinds = findChatContactInfo(bio);
  return kinds.length > 0 ? describeBioContactBlock(kinds) : null;
}

/** The same copy for the server's refusal; null when the error is something else. */
export function describeBioRefusal(error: unknown): string | null {
  const message = String((error as { message?: unknown } | null)?.message ?? '');
  return message.includes(BIO_CONTACT_REFUSAL) ? describeBioContactBlock(kindsFromRefusal(error)) : null;
}
