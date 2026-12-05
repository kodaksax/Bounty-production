/**
 * The remote app-version policy (public.app_version_policy) and the decision
 * it produces for the installed binary.
 *
 * Safety rules, all of which fail OPEN (allow) rather than closed:
 *   - force_update_enabled must be exactly `true` to enforce anything.
 *   - A platform's minimum is enforced only when it parses AND that platform's
 *     latest version is set, parses, and is >= the minimum. "Minimum above
 *     latest" is the shape a typo takes ("22.0.0"), and would block everyone.
 *     The database enforces the same rule with CHECK constraints; this is the
 *     second line in case a row ever reaches the client without them.
 *   - An installed version we can't read or parse is never blocked.
 *
 * Build numbers: `<platform>_minimum_build` is optional and independent of the
 * version check. EAS assigns build numbers (appVersionSource: remote,
 * autoIncrement), so they only ever increase per platform; use it to require a
 * specific build when two store builds share a marketing version.
 */

import {
  compareVersions,
  formatVersion,
  parseBuildNumber,
  parseVersion,
  type ParsedVersion,
} from './version-compare';

export type AppPlatform = 'ios' | 'android';

export interface PlatformPolicy {
  minimumVersion: ParsedVersion | null;
  latestVersion: ParsedVersion | null;
  minimumBuild: number | null;
}

export interface AppVersionPolicy {
  forceUpdateEnabled: boolean;
  ios: PlatformPolicy;
  android: PlatformPolicy;
  /** Optional replacement for the update screen's body copy. */
  updateMessage: string | null;
  updatedAt: string | null;
}

export interface NormalizedPolicy {
  policy: AppVersionPolicy;
  /** Fields that were present but rejected, e.g. "ios_minimum_version:unparseable". */
  issues: string[];
}

export interface InstalledApp {
  platform: AppPlatform;
  /** Native marketing version (CFBundleShortVersionString / versionName). */
  version: string | null;
  /** Native build number (CFBundleVersion / versionCode). */
  build: string | null;
}

export type DecisionReason =
  | 'no_policy'
  | 'enforcement_disabled'
  | 'no_minimum'
  | 'installed_version_unknown'
  | 'meets_minimum'
  | 'below_minimum_version'
  | 'below_minimum_build';

export interface GateDecision {
  status: 'allowed' | 'blocked';
  reason: DecisionReason;
  installedVersion: string | null;
  installedBuild: string | null;
  minimumVersion: string | null;
  latestVersion: string | null;
  minimumBuild: number | null;
  updateMessage: string | null;
}

const UPDATE_MESSAGE_MAX_LENGTH = 300;

function normalizePlatform(
  row: Record<string, unknown>,
  platform: AppPlatform,
  issues: string[]
): PlatformPolicy {
  const minKey = `${platform}_minimum_version`;
  const latestKey = `${platform}_latest_version`;
  const buildKey = `${platform}_minimum_build`;

  const rawMin = row[minKey];
  const rawLatest = row[latestKey];
  const rawBuild = row[buildKey];

  let minimumVersion = rawMin == null ? null : parseVersion(rawMin);
  if (rawMin != null && minimumVersion === null) issues.push(`${minKey}:unparseable`);

  const latestVersion = rawLatest == null ? null : parseVersion(rawLatest);
  if (rawLatest != null && latestVersion === null) issues.push(`${latestKey}:unparseable`);

  if (minimumVersion) {
    if (!latestVersion) {
      issues.push(`${minKey}:latest_missing`);
      minimumVersion = null;
    } else if (compareVersions(minimumVersion, latestVersion) > 0) {
      issues.push(`${minKey}:above_latest`);
      minimumVersion = null;
    }
  }

  const minimumBuild = rawBuild == null ? null : parseBuildNumber(rawBuild);
  if (rawBuild != null && minimumBuild === null) issues.push(`${buildKey}:unparseable`);

  return { minimumVersion, latestVersion, minimumBuild };
}

/**
 * Validate a raw policy row. Returns null when the row isn't an object at all
 * (the caller treats that as a failed fetch). Individual bad fields are
 * dropped and reported in `issues`, never thrown.
 */
export function normalizePolicy(raw: unknown): NormalizedPolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const issues: string[] = [];

  const message =
    typeof row.update_message === 'string' ? row.update_message.trim() : '';

  return {
    policy: {
      forceUpdateEnabled: row.force_update_enabled === true,
      ios: normalizePlatform(row, 'ios', issues),
      android: normalizePlatform(row, 'android', issues),
      updateMessage: message ? message.slice(0, UPDATE_MESSAGE_MAX_LENGTH) : null,
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
    },
    issues,
  };
}

/** Decide whether the installed binary may enter the app. */
export function evaluatePolicy(
  policy: AppVersionPolicy | null,
  installed: InstalledApp
): GateDecision {
  const platformPolicy = policy ? policy[installed.platform] : null;
  const base = {
    installedVersion: installed.version,
    installedBuild: installed.build,
    minimumVersion: platformPolicy?.minimumVersion
      ? formatVersion(platformPolicy.minimumVersion)
      : null,
    latestVersion: platformPolicy?.latestVersion
      ? formatVersion(platformPolicy.latestVersion)
      : null,
    minimumBuild: platformPolicy?.minimumBuild ?? null,
    updateMessage: policy?.updateMessage ?? null,
  };
  const allow = (reason: DecisionReason): GateDecision => ({ ...base, status: 'allowed', reason });
  const block = (reason: DecisionReason): GateDecision => ({ ...base, status: 'blocked', reason });

  if (!policy || !platformPolicy) return allow('no_policy');
  if (!policy.forceUpdateEnabled) return allow('enforcement_disabled');
  if (!platformPolicy.minimumVersion && platformPolicy.minimumBuild === null) {
    return allow('no_minimum');
  }

  const installedVersion = parseVersion(installed.version);
  if (platformPolicy.minimumVersion) {
    if (!installedVersion) return allow('installed_version_unknown');
    if (compareVersions(installedVersion, platformPolicy.minimumVersion) < 0) {
      return block('below_minimum_version');
    }
  }

  if (platformPolicy.minimumBuild !== null) {
    const installedBuild = parseBuildNumber(installed.build);
    if (installedBuild === null) {
      // Only a build minimum is set and we can't read the build: fail open.
      // (If a version minimum was also set, it has already passed above.)
      return platformPolicy.minimumVersion
        ? allow('meets_minimum')
        : allow('installed_version_unknown');
    }
    if (installedBuild < platformPolicy.minimumBuild) return block('below_minimum_build');
  }

  return allow('meets_minimum');
}
