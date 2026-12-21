/**
 * Mandatory app-version enforcement. See gate-controller.ts for the startup /
 * resume behavior and policy.ts for the fail-open rules.
 */

import { analyticsService, type AnalyticsProperties } from '../services/analytics-service';
import { AppVersionGateController } from './gate-controller';
import { getInstalledApp, isEnforceableRuntime } from './installed-app';
import {
  fetchRemotePolicy,
  readCachedPolicy,
  readLastBlocked,
  writeCachedPolicy,
  writeLastBlocked,
} from './policy-service';

export * from './gate-controller';
export * from './policy';
export * from './store-links';
export { getGateExemption, getInstalledApp, isEnforceableRuntime } from './installed-app';
export * from './gate-simulation';

let controller: AppVersionGateController | null | undefined;

/**
 * The process-wide gate controller, or null where the gate doesn't apply
 * (see getGateExemption: web, Expo Go, internal builds). No controller means no
 * fetch, no resume check and no cache read, so a policy cached by an earlier
 * bundle can't block an exempt build either. One instance per process so a remounted root layout joins
 * the running check instead of starting (and reporting) a second one.
 */
export function getAppVersionGateController(): AppVersionGateController | null {
  if (controller !== undefined) return controller;
  const installed = isEnforceableRuntime() ? getInstalledApp() : null;
  if (!installed) {
    controller = null;
    return controller;
  }
  controller = new AppVersionGateController({
    installed,
    fetchPolicy: () => fetchRemotePolicy(),
    readCache: () => readCachedPolicy(),
    writeCache: raw => writeCachedPolicy(raw),
    readLastBlocked,
    writeLastBlocked,
    track: (event, properties) => {
      void analyticsService.trackEvent(event, properties as AnalyticsProperties);
    },
  });
  return controller;
}

/** Test-only: drop the singleton. */
export function __resetAppVersionGateControllerForTests(): void {
  controller = undefined;
}
