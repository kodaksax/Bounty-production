/**
 * The job someone came for, remembered while they sign in or sign up.
 *
 * A shared link opened signed out leads to the sign-in form or, for a new
 * person, through sign-up, an email confirmation in another app and several
 * onboarding steps. A route param doesn't survive that, so the job waits here
 * and the tab shell opens it once they are in (PendingJobLinkOpener).
 *
 * Kept for a few days, because people confirm their email later. One job: the
 * last link opened wins.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = '@bounty_pending_job_link';
export const PENDING_JOB_LINK_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Best effort: without it they land on the feed, as before. */
export async function rememberPendingJobLink(bountyId: string): Promise<void> {
  if (!UUID.test(bountyId)) return;
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify({ bountyId, at: Date.now() }));
  } catch {
    // ignore
  }
}

/** The remembered job id, or null. Never throws. */
export async function readPendingJobLink(): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return null;
    const { bountyId, at } = JSON.parse(raw) ?? {};
    const age = Date.now() - Number(at);
    if (typeof bountyId === 'string' && UUID.test(bountyId) && age >= 0 && age <= PENDING_JOB_LINK_TTL_MS) {
      return bountyId;
    }
    await clearPendingJobLink();
    return null;
  } catch {
    return null;
  }
}

export async function clearPendingJobLink(): Promise<void> {
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
