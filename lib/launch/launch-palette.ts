/**
 * The launch screen's look, shared by the native splash (app.json
 * `expo-splash-screen`) and the in-app copy of it
 * (components/launch/launch-screen.tsx). The two must be identical so the
 * hand-off between them is invisible; __tests__/unit/launch/launch-contract
 * fails if app.json drifts from these values.
 *
 * Light: the app icon itself — white crosshair on the brand green — so
 * opening the app reads as the icon opening up.
 * Dark: the dark app's own page with the crosshair in the dark-surface green,
 * so a night-time launch never flashes bright green.
 *
 * These values need the native build that ships the matching app.json
 * splash; under the fingerprint runtime policy no older binary receives them.
 *
 * The scheme is the phone's, not the in-app Light/Dark preference: the native
 * splash is drawn before any JavaScript runs and can only follow the system.
 */
import { Appearance, type ImageSourcePropType } from 'react-native';
import { palette } from '../themes/colors';

export type LaunchScheme = 'light' | 'dark';

export interface LaunchColors {
  background: string;
  mark: string;
}

export const LAUNCH_PALETTE: Record<LaunchScheme, LaunchColors> = {
  light: { background: palette.green[600], mark: palette.white },
  dark: { background: palette.navy[950], mark: palette.green[500] },
};

/** The exact files app.json hands the native splash, per scheme (scripts/generate-launch-assets.js). */
export const LAUNCH_MARK_IMAGES: Record<LaunchScheme, ImageSourcePropType> = {
  light: require('../../assets/images/splash-mark.png'),
  dark: require('../../assets/images/splash-mark-dark.png'),
};

/** The splash image's box in pt/dp (app.json `imageWidth`). */
export const LAUNCH_MARK_SIZE = 104;

/** The visible crosshair inside that box: the generated marks are cropped to it. */
export const LAUNCH_MARK_SPAN = 104;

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
