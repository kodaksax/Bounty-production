/**
 * What binary is running, for the mandatory-update gate.
 *
 * Reads expo-application's NATIVE values, never Constants.expoConfig.version:
 * the expoConfig comes from the running JS bundle's manifest, so an EAS
 * Update (OTA) can change it, while nativeApplicationVersion /
 * nativeBuildVersion are compiled into the store binary. An OTA update must
 * never count as having installed a newer store build.
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { getBuildChannel } from '../config/env-guard';
import type { InstalledApp } from './policy';

/**
 * A development build: never sent to a store, so a store-version minimum
 * means nothing for it. Its native version is whatever app.json said when the
 * dev client was compiled, which falls behind the moment the version is
 * bumped, so enforcing the gate would lock developers out.
 *   - __DEV__: any debug bundle served by Metro, including local
 *     `expo run:*` builds, which have no EAS channel.
 *   - channel 'development': the eas.json development profile. The channel is
 *     compiled into the binary (see env-guard.ts), so an OTA can't fake it.
 */
export function isDevelopmentBuild(): boolean {
  if (typeof __DEV__ !== 'undefined' && __DEV__) return true;
  return getBuildChannel() === 'development';
}

/**
 * The gate runs only in real iOS/Android release builds. Skipped on web (no
 * store binary), in Expo Go (the native version is Expo Go's own), and in
 * development builds (see isDevelopmentBuild).
 */
export function isEnforceableRuntime(): boolean {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return false;
  if (isDevelopmentBuild()) return false;
  try {
    // 'storeClient' = Expo Go.
    if ((Constants as { executionEnvironment?: string }).executionEnvironment === 'storeClient') {
      return false;
    }
  } catch {
    // Constants unavailable: treat as a normal build.
  }
  return true;
}

export function getInstalledApp(): InstalledApp | null {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return null;
  let version: string | null = null;
  let build: string | null = null;
  try {
    // Required lazily so a native-module failure can't break the root layout.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Application = require('expo-application');
    version = Application.nativeApplicationVersion ?? null;
    build = Application.nativeBuildVersion ?? null;
  } catch {
    // Unknown version -> the policy evaluator fails open.
  }
  return { platform: Platform.OS, version, build };
}
