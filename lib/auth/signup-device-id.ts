import { storage } from '../storage';
import { generateCorrelationId } from '../utils/auth-errors';

const KEY = 'bounty_signup_device_id';

/**
 * A random id for this install, sent with sign-up so the server can limit how
 * many accounts one device creates (#1177). It says nothing about the hardware
 * and is used for nothing else; the server stores only a hash of it.
 */
export async function getSignupDeviceId(): Promise<string> {
  const existing = await storage.getItem(KEY);
  if (existing) return existing;
  const id = generateCorrelationId('device');
  await storage.setItem(KEY, id);
  return id;
}
