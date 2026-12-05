/**
 * The only module that talks to expo-splash-screen.
 *
 * Both native splash managers hide the splash on their own the moment React
 * mounts its first view (iOS RCTContentDidAppearNotification, Android
 * CONTENT_APPEARED), and expo-router asks to hide it again once its navigator
 * is ready — unless preventAutoHideAsync() has already been called by then.
 * It used to be called from a RootLayout effect, after analytics had
 * initialised, so it always lost that race: the splash vanished on the first
 * frame and users saw an empty frame, a flat green view and a spinner instead.
 *
 * index.js now calls preventNativeSplashAutoHide() before the root component
 * is registered, and the launch screen calls hideNativeSplash() once its own
 * identical copy of the splash has painted.
 *
 * Loaded lazily and fully guarded: the native module is absent on web and in
 * some test/CI runtimes, and nothing here may throw on the launch path.
 */

type SplashModule = typeof import('expo-splash-screen');

/** Native splash → in-app launch screen cross-fade. The two are identical, so this only softens sub-pixel differences. */
export const NATIVE_SPLASH_HANDOFF_MS = 200;

let cached: SplashModule | null | undefined;

function splashModule(): SplashModule | null {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    cached = require('expo-splash-screen') as SplashModule;
  } catch {
    cached = null;
  }
  return cached;
}

function runningInExpoGo(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const expo = require('expo') as { isRunningInExpoGo?: () => boolean };
    return typeof expo.isRunningInExpoGo === 'function' && expo.isRunningInExpoGo();
  } catch {
    return false;
  }
}

/** Keep the native splash up until hideNativeSplash(). Call once, before the root component registers. */
export function preventNativeSplashAutoHide(): void {
  const splash = splashModule();
  if (!splash) return;
  try {
    // Expo Go cannot customise its splash and warns if asked.
    if (!runningInExpoGo() && typeof splash.setOptions === 'function') {
      splash.setOptions({ fade: true, duration: NATIVE_SPLASH_HANDOFF_MS });
    }
  } catch {
    // options are cosmetic
  }
  try {
    const pending = splash.preventAutoHideAsync?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    // no native splash registered (web, extensions, tests)
  }
}

/** Hide the native splash. Idempotent and never throws. */
export function hideNativeSplash(): void {
  const splash = splashModule();
  if (!splash) return;
  try {
    const pending = splash.hideAsync?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    // already hidden, or none registered for this view controller
  }
}
