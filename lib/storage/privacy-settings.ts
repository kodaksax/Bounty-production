/**
 * Privacy & Security screen settings on the device.
 *
 * Only the two profile-visibility switches are stored. Earlier builds wrote the
 * screen's whole state under this key on every keystroke, including the
 * change-password fields; `loadPrivacySettings` rewrites any such entry so it
 * holds the visibility switches and nothing else.
 */
import {
  deleteSecureItem,
  getSecureJSON,
  SecureKeys,
  setSecureJSON,
} from '../utils/secure-storage';

export interface StoredPrivacySettings {
  showProfilePublic: boolean;
  showCompletedBounties: boolean;
}

const STORED_FIELDS: (keyof StoredPrivacySettings)[] = ['showProfilePublic', 'showCompletedBounties'];

/** Keeps only the stored fields, and only when they are booleans. */
export function pickStoredPrivacySettings(value: unknown): Partial<StoredPrivacySettings> {
  const out: Partial<StoredPrivacySettings> = {};
  if (!value || typeof value !== 'object') return out;
  const record = value as Record<string, unknown>;
  for (const field of STORED_FIELDS) {
    if (typeof record[field] === 'boolean') out[field] = record[field] as boolean;
  }
  return out;
}

/**
 * Reads the stored switches. If the entry holds anything else, it is deleted
 * and written back with the switches only.
 */
export async function loadPrivacySettings(): Promise<Partial<StoredPrivacySettings>> {
  const stored = await getSecureJSON<Record<string, unknown>>(SecureKeys.PRIVACY_SETTINGS);
  if (!stored || typeof stored !== 'object') return {};

  const settings = pickStoredPrivacySettings(stored);
  const hasOtherFields = Object.keys(stored).some(
    key => !STORED_FIELDS.includes(key as keyof StoredPrivacySettings)
  );
  if (hasOtherFields) {
    // Delete first so a copy in the fallback store goes too, then write back.
    await deleteSecureItem(SecureKeys.PRIVACY_SETTINGS);
    if (Object.keys(settings).length > 0) {
      await setSecureJSON(SecureKeys.PRIVACY_SETTINGS, settings);
    }
  }
  return settings;
}

export async function savePrivacySettings(settings: StoredPrivacySettings): Promise<void> {
  await setSecureJSON(SecureKeys.PRIVACY_SETTINGS, pickStoredPrivacySettings(settings));
}
