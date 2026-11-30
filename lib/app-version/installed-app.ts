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
import type { InstalledApp } from './policy';

/**
 * The gate runs only in real iOS/Android builds. Skipped on web (no store
 * binary) and in Expo Go, where the native version is Expo Go's own.
 */
export function isEnforceableRuntime(): boolean {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return false;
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
