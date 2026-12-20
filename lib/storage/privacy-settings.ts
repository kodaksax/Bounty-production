/**
 * Removes what earlier builds left on the device under the privacy-settings
 * key: the change-password fields (the screen's whole state was once written
 * on every keystroke), and two "profile visibility" switches that were stored
 * here and read by nothing, so turning them off hid nothing (#1167).
 *
 * Nothing is written under this key any more.
 */
import { deleteSecureItem, SecureKeys } from '../utils/secure-storage';

export async function clearStoredPrivacySettings(): Promise<void> {
  await deleteSecureItem(SecureKeys.PRIVACY_SETTINGS);
}
