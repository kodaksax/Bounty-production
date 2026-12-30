/**
 * "How did you hear about Bounty?": the options, when to ask, and saving the
 * answer. The UI is components/onboarding/AcquisitionQuestion.tsx and the
 * state machine both surfaces share is hooks/useAcquisitionQuestion.ts.
 *
 * The answer is SELF-REPORTED. It lives in its own table
 * (public.acquisition_self_reports) and its own PostHog person property
 * (`self_reported_source`), never in marketing_attribution, install_source or
 * attribution_status, which hold what was observed.
 *
 * Nothing here may hold up onboarding or posting: every function resolves
 * rather than throws, and no caller awaits a save before moving on.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { setPersonPropertiesOnce } from '../posthog';
import { supabase } from '../supabase';
import { logger } from '../utils/error-logger';

/** Stored values. Must match the check list in 20261227150000_acquisition_dont_remember.sql. */
export type AcquisitionSource =
  | 'web_search'
  | 'app_store'
  | 'ai_assistant'
  | 'instagram'
  | 'facebook'
  | 'tiktok'
  | 'reddit'
  | 'nextdoor'
  | 'flyer'
  | 'friend'
  | 'partner'
  | 'other'
  | 'dont_remember';

/** Where the app asks. The table also allows 'web', which the website uses. */
export type AcquisitionSurface = 'onboarding' | 'first_post';

export interface AcquisitionOption {
  label: string;
  value: AcquisitionSource;
}

export const ACQUISITION_QUESTION = 'How did you hear about Bounty?';

export const ACQUISITION_OPTIONS: readonly AcquisitionOption[] = [
  { label: 'Google or web search', value: 'web_search' },
  { label: 'App Store or Play Store', value: 'app_store' },
  { label: 'ChatGPT or another AI', value: 'ai_assistant' },
  { label: 'Instagram', value: 'instagram' },
  { label: 'Facebook', value: 'facebook' },
  { label: 'TikTok', value: 'tiktok' },
  { label: 'Reddit', value: 'reddit' },
  { label: 'Nextdoor', value: 'nextdoor' },
  { label: 'Flyer or poster', value: 'flyer' },
  { label: 'Friend or family', value: 'friend' },
  { label: 'Through another business', value: 'partner' },
  { label: 'Other', value: 'other' },
  { label: "Don't remember", value: 'dont_remember' },
];

/** Not sources, so they stay at the end in this order. */
const LAST_OPTIONS: readonly AcquisitionSource[] = ['other', 'dont_remember'];

/** A new order for the sources, so none gains from its position. */
export function shuffleAcquisitionOptions(random: () => number = Math.random): AcquisitionOption[] {
  const shuffled = ACQUISITION_OPTIONS.filter(option => !LAST_OPTIONS.includes(option.value));
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return [...shuffled, ...ACQUISITION_OPTIONS.filter(option => LAST_OPTIONS.includes(option.value))];
}

let sessionOptions: AcquisitionOption[] | null = null;

/** The options in this app session's order: shuffled once, then stable. */
export function getSessionAcquisitionOptions(): AcquisitionOption[] {
  sessionOptions ??= shuffleAcquisitionOptions();
  return sessionOptions;
}

// ── What this device has already asked this account ────────────────────────

/**
 * 'shown' means it was on screen and got no answer. 'skipped' is no longer
 * written (the Skip button is gone) but is still stored on devices that used it.
 */
export type AcquisitionSurfaceState = 'shown' | 'answered' | 'skipped';
type AskedRecord = Partial<Record<AcquisitionSurface, AcquisitionSurfaceState>>;

/** Followed by the user id. Cleared on account deletion (account-deletion-service.ts). */
export const ACQUISITION_QUESTION_KEY_PREFIX = '@bounty_acquisition_question:';

// Read once per account per launch, then kept in memory, so a write that
// follows another within a tick builds on it rather than on stale storage.
const records = new Map<string, Promise<AskedRecord | null>>();

async function readRecord(userId: string): Promise<AskedRecord | null> {
  try {
    const raw = await AsyncStorage.getItem(`${ACQUISITION_QUESTION_KEY_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    logger.warning('[acquisition] could not read which surfaces were asked', { error });
    return null;
  }
}

function loadRecord(userId: string): Promise<AskedRecord | null> {
  let record = records.get(userId);
  if (!record) {
    record = readRecord(userId);
    records.set(userId, record);
  }
  return record;
}

/** Remembers, on this device and for this account, how a surface ended. */
export async function recordAcquisitionSurface(
  userId: string,
  surface: AcquisitionSurface,
  state: AcquisitionSurfaceState
): Promise<void> {
  const next = loadRecord(userId).then(record => ({ ...record, [surface]: state }));
  records.set(userId, next);
  try {
    await AsyncStorage.setItem(
      `${ACQUISITION_QUESTION_KEY_PREFIX}${userId}`,
      JSON.stringify(await next)
    );
  } catch (error) {
    logger.warning('[acquisition] could not remember the asked surface', { surface, error });
  }
}

/** True only when the server confirms there is no answer yet. */
async function hasNoSavedAnswer(userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('acquisition_self_reports')
    .select('source')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) {
    logger.warning('[acquisition] could not check for a saved answer', { code: error.code });
    return false;
  }
  return !data;
}

/**
 * Whether to ask on this surface. Each surface is shown at most once per
 * account on a device, so any doubt (unreadable storage, a failed lookup)
 * means no.
 *
 * `first_post` asks after a post for any account with no saved answer: one
 * that was asked in onboarding and gave none, and one that never saw the
 * onboarding question. The second group is most accounts: the question only
 * reached the app by over-the-air update, which loads on the second launch,
 * after onboarding (owner's go, 2026-12-29). An account that answered on this
 * device is not asked again, and the server decides for everyone else.
 */
export async function shouldAskAcquisition(
  userId: string,
  surface: AcquisitionSurface
): Promise<boolean> {
  try {
    const record = await loadRecord(userId);
    if (!record || record[surface]) return false;
    if (surface === 'onboarding') return true;
    if (record.onboarding === 'answered') return false;
    return await hasNoSavedAnswer(userId);
  } catch (error) {
    logger.warning('[acquisition] could not decide whether to ask', { surface, error });
    return false;
  }
}

// ── Saving ─────────────────────────────────────────────────────────────────

const UNIQUE_VIOLATION = '23505';

/**
 * Saves the answer: one insert, no retry, never throws. A duplicate key means
 * this account already answered (another device, or a reinstall), which counts
 * as saved: the first answer stands, and it is the one sent to PostHog.
 */
export async function saveAcquisitionSelfReport({
  userId,
  source,
  surface,
}: {
  userId: string;
  source: AcquisitionSource;
  surface: AcquisitionSurface;
}): Promise<boolean> {
  try {
    const { error } = await supabase
      .from('acquisition_self_reports')
      .insert({ user_id: userId, source, surface });

    let storedSource: string | undefined = source;
    if (error) {
      if (error.code !== UNIQUE_VIOLATION) {
        logger.warning('[acquisition] self-report not saved', { surface, code: error.code });
        return false;
      }
      const { data } = await supabase
        .from('acquisition_self_reports')
        .select('source')
        .eq('user_id', userId)
        .maybeSingle();
      storedSource = data?.source;
    }

    if (storedSource) setPersonPropertiesOnce({ self_reported_source: storedSource });
    return true;
  } catch (error) {
    logger.warning('[acquisition] self-report not saved', { surface, error });
    return false;
  }
}

/** Test-only: forget this launch's shuffle and remembered surfaces. */
export function __resetAcquisitionQuestionForTests(): void {
  sessionOptions = null;
  records.clear();
}
