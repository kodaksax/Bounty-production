/**
 * Bounty's store listings: the one place the app names them.
 *
 * IDs come from the repo, not invented:
 *   - iOS App Store ID: eas.json submit.*.ios.ascAppId
 *   - Android package:  app.json expo.android.package
 * The same values are used by the email templates and the app-link edge
 * function (supabase/functions/_shared/email-design-v2.ts, app-link/index.ts).
 */

import { Linking } from 'react-native';
import type { AppPlatform } from './policy';

export const IOS_APP_STORE_ID = '6756679797';
export const ANDROID_PACKAGE_NAME = 'app.bountyfinder.BOUNTYExpo';

export const APP_STORE_URL = `https://apps.apple.com/app/id${IOS_APP_STORE_ID}`;
export const PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE_NAME}`;

export type StoreUrlKind = 'native' | 'web';

export interface StoreTarget {
  url: string;
  kind: StoreUrlKind;
}

/**
 * Ordered attempts: the store app's own scheme first, then the https listing
 * (which iOS hands to the App Store anyway and Android opens in the browser
 * when the Play Store app is missing or disabled).
 *
 * canOpenURL is deliberately not used: on iOS it needs the scheme declared in
 * LSApplicationQueriesSchemes (a native change, which would move the
 * fingerprint runtime version), and on Android 11+ package visibility makes it
 * unreliable. openURL rejecting is the signal to try the next target.
 */
export function storeTargets(platform: AppPlatform): StoreTarget[] {
  if (platform === 'ios') {
    return [
      { url: `itms-apps://apps.apple.com/app/id${IOS_APP_STORE_ID}`, kind: 'native' },
      { url: APP_STORE_URL, kind: 'web' },
    ];
  }
  return [
    { url: `market://details?id=${ANDROID_PACKAGE_NAME}`, kind: 'native' },
    { url: PLAY_STORE_URL, kind: 'web' },
  ];
}

export interface OpenStoreResult {
  opened: boolean;
  /** The target that opened, or null when every attempt failed. */
  target: StoreTarget | null;
  attempts: number;
}

/**
 * Open the store listing for `platform`. Resolves (never rejects) with which
 * target opened. Opening the store says nothing about whether the user
 * actually updates; the gate only lifts when a supported binary starts.
 */
export async function openStoreListing(
  platform: AppPlatform,
  openURL: (url: string) => Promise<unknown> = url => Linking.openURL(url)
): Promise<OpenStoreResult> {
  const targets = storeTargets(platform);
  let attempts = 0;
  for (const target of targets) {
    attempts += 1;
    try {
      await openURL(target.url);
      return { opened: true, target, attempts };
    } catch {
      // Try the next target.
    }
  }
  return { opened: false, target: null, attempts };
}
