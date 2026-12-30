/**
 * The first open of a new install waits for the latest over-the-air update.
 *
 * A store download always starts on the JavaScript built into it. expo-updates
 * then fetches the newest update in the background and only uses it on the NEXT
 * cold start, so onboarding, which people finish in their first session, always
 * ran on the store build's code. Here the app downloads that update behind the
 * launch screen and restarts into it before any screen mounts.
 *
 * - Once per install of a store build. Every other launch passes straight
 *   through, synchronously.
 * - Never strands anyone: offline, a failed check or a slow download opens the
 *   app on the built-in code after FIRST_LAUNCH_UPDATE_MAX_WAIT_MS at most. A
 *   download that finishes later is used on the next cold start, never by
 *   restarting under someone who is already using the app.
 * - No restart loop: the attempt is recorded before anything is downloaded.
 *
 * Done in JS rather than with `updates.fallbackToCacheTimeout` in app.json,
 * which would hold EVERY launch and change the fingerprint runtime version, so
 * updates would stop reaching the builds already in the stores.
 *
 * It only helps installs of a store build that contains this file: the code
 * that waits has to be in the download itself.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

/** The longest a first open may wait, check and download together. */
export const FIRST_LAUNCH_UPDATE_MAX_WAIT_MS = 15000;
/** How long to give a requested restart before opening the app anyway. */
export const FIRST_LAUNCH_RELOAD_GRACE_MS = 5000;

export const FIRST_LAUNCH_UPDATE_KEY = '@bounty_first_launch_update';

let pending: boolean | null = null;
let run: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Only a release build running the code it was installed with has anything to wait for. */
function mayNeedUpdate(): boolean {
  try {
    if (__DEV__ || (Platform.OS !== 'ios' && Platform.OS !== 'android')) return false;
    // After an emergency launch the newest update has just failed to start.
    return Updates.isEnabled && Updates.isEmbeddedLaunch && !Updates.isEmergencyLaunch;
  } catch {
    return false;
  }
}

/** True while the app must not open yet. */
export function isFirstLaunchUpdatePending(): boolean {
  pending ??= mayNeedUpdate();
  return pending;
}

/**
 * This install of this build. The install time matters on Android, where a
 * backup restores AsyncStorage onto a new phone: without it that phone would
 * look as if it had already waited.
 */
async function installId(): Promise<string> {
  const build = Application.nativeBuildVersion ?? 'unknown';
  try {
    return `${build}:${(await Application.getInstallationTimeAsync()).getTime()}`;
  } catch {
    return build;
  }
}

/** Records the attempt. False if it was already made, or can't be recorded (a loop would be possible). */
async function claimAttempt(): Promise<boolean> {
  const id = await installId();
  if ((await AsyncStorage.getItem(FIRST_LAUNCH_UPDATE_KEY)) === id) return false;
  await AsyncStorage.setItem(FIRST_LAUNCH_UPDATE_KEY, id);
  return true;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function updateAndRestart(hasExpired: () => boolean, onRestart: () => void): Promise<void> {
  if (!(await claimAttempt()) || hasExpired()) return;
  const { isAvailable } = await Updates.checkForUpdateAsync();
  if (!isAvailable || hasExpired()) return;
  const { isNew } = await Updates.fetchUpdateAsync();
  if (!isNew || hasExpired()) return;
  onRestart();
  await Updates.reloadAsync();
  // Resolves just before the restart, so stay behind the launch screen for it.
  await wait(FIRST_LAUNCH_RELOAD_GRACE_MS);
}

/** Starts the wait (once per launch) and resolves when the app may open. Never rejects. */
export function runFirstLaunchUpdate(): Promise<void> {
  if (!isFirstLaunchUpdatePending()) return Promise.resolve();
  run ??= new Promise<void>(resolve => {
    let expired = false;
    const open = () => {
      clearTimeout(timer);
      expired = true;
      pending = false;
      listeners.forEach(listener => listener());
      resolve();
    };
    let timer = setTimeout(open, FIRST_LAUNCH_UPDATE_MAX_WAIT_MS);
    updateAndRestart(
      () => expired,
      // The restart is coming: the deadline must not open the app under it. If
      // it never happens, open anyway.
      () => {
        clearTimeout(timer);
        timer = setTimeout(open, FIRST_LAUNCH_RELOAD_GRACE_MS);
      }
    )
      .catch(error => {
        console.warn('[first-launch-update] opening without the latest update', error);
      })
      .finally(open);
  });
  return run;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFirstLaunchUpdatePending(): boolean {
  return useSyncExternalStore(subscribe, isFirstLaunchUpdatePending, () => false);
}

/** Tests only. */
export function resetFirstLaunchUpdateForTests(): void {
  pending = null;
  run = null;
  listeners.clear();
}
