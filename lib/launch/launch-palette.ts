/**
 * The launch screen's look, shared by the native splash (app.json
 * `expo-splash-screen`) and the in-app copy of it
 * (components/launch/launch-screen.tsx). The two must be identical so the
 * hand-off between them is invisible; __tests__/unit/launch/launch-contract
 * fails if app.json drifts from these values.
 *
 * These values match the splash already compiled into the shipped binaries
 * (white crosshair from bounty-icon.png on #15803d, 200pt/dp image box, no
 * dark variant), so this ships over the air without a native build. A native
 * redesign changes app.json and this file together.
 *
 * The scheme is the phone's, not the in-app Light/Dark preference: the native
 * splash is drawn before any JavaScript runs and can only follow the system.
 */
import { Appearance, type ImageSourcePropType } from 'react-native';

export type LaunchScheme = 'light' | 'dark';

export interface LaunchColors {
  background: string;
  mark: string;
}

const NATIVE_SPLASH: LaunchColors = { background: '#15803d', mark: '#FFFFFF' };

// The shipped splash has no dark variant, so dark mode launches on the same green.
export const LAUNCH_PALETTE: Record<LaunchScheme, LaunchColors> = {
  light: NATIVE_SPLASH,
  dark: NATIVE_SPLASH,
};

const SPLASH_IMAGE: ImageSourcePropType = require('../../assets/images/bounty-icon.png');

/** The exact file app.json hands the native splash, per scheme. */
export const LAUNCH_MARK_IMAGES: Record<LaunchScheme, ImageSourcePropType> = {
  light: SPLASH_IMAGE,
  dark: SPLASH_IMAGE,
};

/** The splash image's box in pt/dp (app.json `imageWidth`), padding included. */
export const LAUNCH_MARK_SIZE = 200;

/** The visible crosshair inside that box: bounty-icon.png's mark spans 60% of its canvas. */
export const LAUNCH_MARK_SPAN = 120;

export function launchSchemeFor(colorScheme: string | null | undefined): LaunchScheme {
  return colorScheme === 'dark' ? 'dark' : 'light';
}

/** The phone's scheme right now, as the native splash saw it. Never throws. */
export function currentLaunchScheme(): LaunchScheme {
  try {
    return launchSchemeFor(Appearance?.getColorScheme?.());
  } catch {
    return 'light';
  }
}
