/**
 * A helper's note and photos for a job, kept until they are sent (#1169).
 *
 * They lived only in the screen's memory, so when the phone closed the app or
 * a notification was followed, the note was gone and photos that had already
 * uploaded had to be picked and uploaded again.
 *
 * One per person and job, on this device only, shared by the job page and the
 * chat so either can finish what the other started. Removed when the work is
 * sent and when the person signs out. Never throws: losing a draft must not
 * stop anyone from sending their work.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ProofItem } from '../services/completion-types';
import { isRemoteProofUrl } from '../utils/work-submission';

export const WORK_DRAFT_KEY_PREFIX = '@bounty_work_draft:';
/** Still unsent after this long, the job has been settled some other way. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface WorkDraft {
  message: string;
  proofItems: ProofItem[];
  savedAt: number;
}

const keyFor = (hunterId: string, bountyId: string) => `${WORK_DRAFT_KEY_PREFIX}${hunterId}:${bountyId}`;

/**
 * Photos that finished uploading, by their shared address. The copy on this
 * phone sits in a cache the system empties, so next time it may not be there.
 */
const uploadedOnly = (items: unknown): ProofItem[] =>
  (Array.isArray(items) ? (items as ProofItem[]) : [])
    .filter((item) => !!item?.id && isRemoteProofUrl(item.url))
    .map(({ uri: _onThisPhone, ...item }) => item);

export async function readWorkDraft(hunterId: string, bountyId: string): Promise<WorkDraft | null> {
  try {
    const raw = await AsyncStorage.getItem(keyFor(hunterId, bountyId));
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<WorkDraft> | null;
    const savedAt = Number(saved?.savedAt);
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > MAX_AGE_MS) {
      await clearWorkDraft(hunterId, bountyId);
      return null;
    }
    const message = typeof saved?.message === 'string' ? saved.message : '';
    const proofItems = uploadedOnly(saved?.proofItems);
    return message.trim() || proofItems.length > 0 ? { message, proofItems, savedAt } : null;
  } catch {
    return null;
  }
}

/** Saves what is there now; saving nothing removes the draft. */
export async function saveWorkDraft(
  hunterId: string,
  bountyId: string,
  { message, proofItems }: Pick<WorkDraft, 'message' | 'proofItems'>
): Promise<void> {
  try {
    const uploaded = uploadedOnly(proofItems);
    if (!message.trim() && uploaded.length === 0) {
      await AsyncStorage.removeItem(keyFor(hunterId, bountyId));
      return;
    }
    const draft: WorkDraft = { message, proofItems: uploaded, savedAt: Date.now() };
    await AsyncStorage.setItem(keyFor(hunterId, bountyId), JSON.stringify(draft));
  } catch {
    // The work can still be sent from what is on screen.
  }
}

export async function clearWorkDraft(hunterId: string, bountyId: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(keyFor(hunterId, bountyId));
  } catch {
    // At worst an old draft is offered once more; sending is checked by the server.
  }
}

/** Every draft this person left on the device, for sign-out. */
export async function clearWorkDraftsForUser(hunterId: string | null | undefined): Promise<void> {
  if (!hunterId) return;
  try {
    const prefix = `${WORK_DRAFT_KEY_PREFIX}${hunterId}:`;
    const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(prefix));
    if (keys.length > 0) await AsyncStorage.multiRemove(keys);
  } catch {
    // Best effort, as the rest of the sign-out cleanup.
  }
}
