/**
 * What binary is running, and whether the mandatory-update gate applies to it.
 *
 * Reads expo-application's NATIVE values, never Constants.expoConfig.version:
 * the expoConfig comes from the running JS bundle's manifest, so an EAS
 * Update (OTA) can change it, while nativeApplicationVersion /
 * nativeBuildVersion are compiled into the store binary. An OTA update must
 * never count as having installed a newer store build.
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { CHANNEL_TO_SUPABASE_REF, getBuildChannel } from '../config/env-guard';
import type { InstalledApp } from './policy';

/**
 * eas.json channels whose builds never go to App Store / Google Play users:
 * the development, staging and preview (channel `beta`) profiles. A store
 * minimum means nothing for them. The staging app even has its own bundle id,
 * so installing the store version would not replace it: a block could never be
 * cleared from the phone.
 *
 * An allowlist on purpose: `production`, a missing channel and any channel
 * nobody has listed here stay enforced. The channel is compiled into the
 * binary (see env-guard.ts); neither an OTA update nor an EXPO_PUBLIC_*
 * variable changes it.
 */
export const EXEMPT_CHANNELS: readonly string[] = ['development', 'staging', 'beta'];

function isExemptChannel(channel: string | null): boolean {
  if (!channel || !EXEMPT_CHANNELS.includes(channel)) return false;
  // Second lock: a channel mapped to the production backend is production,
  // whatever it is called.
  return CHANNEL_TO_SUPABASE_REF[channel] !== CHANNEL_TO_SUPABASE_REF.production;
}

/**
 * An iOS Simulator binary. Compiled in (`#if targetEnvironment(simulator)` in
 * expo-device), so no phone can report it. The App Store doesn't exist there,
 * so a block could never be cleared. This is what locked developers out: a
 * local simulator client has no channel, and `expo start --no-dev` makes
 * __DEV__ false, so it looked like an old store build.
 *
 * iOS only: Android emulators are detected by heuristics and can run Google
 * Play, so they stay enforced.
 */
function isIosSimulator(): boolean {
  if (Platform.OS !== 'ios') return false;
  try {
    // Required lazily so a native-module failure can't break the root layout.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-device').isDevice === false;
  } catch {
    return false; // Unknown: treat as a phone, stay enforced.
  }
}

/** Why the gate doesn't apply to this runtime. */
export type GateExemption =
  | 'not_native' // web: no store binary
  | 'expo_go' // the native version is Expo Go's own
  | 'dev_bundle' // __DEV__: any debug bundle served by Metro
  | 'internal_channel'
  | 'ios_simulator';

/** Null means the gate is enforced: every production build. */
export function getGateExemption(): GateExemption | null {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return 'not_native';
  try {
    // 'storeClient' = Expo Go.
    if ((Constants as { executionEnvironment?: string }).executionEnvironment === 'storeClient') {
      return 'expo_go';
    }
  } catch {
    // Constants unavailable: treat as a normal build.
  }
  if (typeof __DEV__ !== 'undefined' && __DEV__) return 'dev_bundle';
  if (isExemptChannel(getBuildChannel())) return 'internal_channel';
  if (isIosSimulator()) return 'ios_simulator';
  return null;
}

export function isEnforceableRuntime(): boolean {
  return getGateExemption() === null;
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
