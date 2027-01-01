/**
 * What the profile editor says when saving failed. The reason comes from
 * authProfileService.takeLastUpdateError(); updateProfile() itself only
 * returns null.
 */
import { getAccountStatusErrorMessage } from './account-status-errors';
import { normalizeError } from './app-error';
import { describeProfileContactRefusal, isProfileContactRefusal } from './profile-contact-rules';

export const PROFILE_SAVE_COPY = {
  usernameTaken: 'That username is taken. Choose another one.',
  offline: "We couldn't save your changes. Check your connection and try again. Your edits are still here.",
  generic: "We couldn't save your profile. Your edits are still here. Please try again.",
} as const;

export function describeProfileSaveError(error: unknown): string {
  if (!error) return PROFILE_SAVE_COPY.generic;
  const e = error as { code?: unknown; message?: unknown; details?: unknown };
  const text = `${String(e?.message ?? '')} ${String(e?.details ?? '')}`.toLowerCase();
  if (String(e?.code ?? '') === '23505' && text.includes('username')) {
    return PROFILE_SAVE_COPY.usernameTaken;
  }
  // A phone number, email or link in a public field (20270101120000).
  if (isProfileContactRefusal(error)) return describeProfileContactRefusal(error);
  const accountStatus = getAccountStatusErrorMessage(error);
  if (accountStatus) return accountStatus.message;
  if (normalizeError(error, { kind: 'write' }).category === 'network') {
    return PROFILE_SAVE_COPY.offline;
  }
  return PROFILE_SAVE_COPY.generic;
}
