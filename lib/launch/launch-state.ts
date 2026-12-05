/**
 * Process-wide launch state: when is the first real screen up, and has the
 * launch screen finished leaving?
 *
 * The launch screen (components/launch/launch-screen.tsx) covers the app from
 * the native splash until something below reports that the screen the user
 * will actually use is on screen. Exactly one of these is enough:
 *
 *   home             the tab shell finished its own checks (app/tabs/bounty-app.tsx)
 *   sign_in          the root gate settled on the sign-in form (app/index.tsx)
 *   connection       the root gate settled on "Connection interrupted"
 *   route            any other destination is mounted, e.g. a deep link,
 *                    onboarding or an auth screen (LaunchRouteReporter)
 *   update_required  the mandatory-update gate blocked this binary
 *   error            the root error boundary caught a render error
 *
 * The launch screen also has its own time cap, so a missing signal can only
 * make it leave late, never strand it.
 *
 * Module state on purpose: it must survive the root layout remounting (an
 * Android activity recreated inside a live JS runtime), so a warm start never
 * shows the launch screen again.
 */
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

export type LaunchReadyReason =
  | 'home'
  | 'sign_in'
  | 'connection'
  | 'route'
  | 'update_required'
  | 'error';

let readyReason: LaunchReadyReason | null = null;
let finished = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // a listener must never break the launch path
    }
  }
}

/** Reports that the first real screen is up. The first report wins. */
export function markLaunchReady(reason: LaunchReadyReason): void {
  if (readyReason !== null) return;
  readyReason = reason;
  emit();
}

export function getLaunchReadyReason(): LaunchReadyReason | null {
  return readyReason;
}

/** Called by the launch screen once it has fully left. */
export function markLaunchScreenFinished(): void {
  if (finished) return;
  finished = true;
  emit();
}

export function hasLaunchScreenFinished(): boolean {
  return finished;
}

/** Native only: web has no native splash, and its prerendered HTML must not be covered. */
export function isLaunchScreenEnabled(): boolean {
  return Platform.OS === 'ios' || Platform.OS === 'android';
}

export function subscribeLaunchState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function launchScreenVisibleSnapshot(): boolean {
  return isLaunchScreenEnabled() && !finished;
}

/** True while the launch screen covers the app (drives the status-bar style). */
export function useLaunchScreenVisible(): boolean {
  return useSyncExternalStore(
    subscribeLaunchState,
    launchScreenVisibleSnapshot,
    launchScreenVisibleSnapshot
  );
}

export function useLaunchReadyReason(): LaunchReadyReason | null {
  return useSyncExternalStore(subscribeLaunchState, getLaunchReadyReason, getLaunchReadyReason);
}

/** Tests only. */
export function resetLaunchStateForTests(): void {
  readyReason = null;
  finished = false;
  listeners.clear();
}
