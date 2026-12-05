/**
 * Version comparison and policy evaluation for the mandatory-update gate
 * (lib/app-version/version-compare.ts, lib/app-version/policy.ts).
 */

import {
  evaluatePolicy,
  normalizePolicy,
  type InstalledApp,
} from '../../../lib/app-version/policy';
import {
  compareVersions,
  parseBuildNumber,
  parseVersion,
} from '../../../lib/app-version/version-compare';

const row = (overrides: Record<string, unknown> = {}) => ({
  ios_minimum_version: '1.0.0',
  ios_latest_version: '2.0.0',
  ios_minimum_build: null,
  android_minimum_version: '1.0.0',
  android_latest_version: '2.0.0',
  android_minimum_build: null,
  force_update_enabled: true,
  update_message: null,
  updated_at: '2026-11-30T12:00:00Z',
  ...overrides,
});

const ios = (version: string | null, build: string | null = '100'): InstalledApp => ({
  platform: 'ios',
  version,
  build,
});
const android = (version: string | null, build: string | null = '100'): InstalledApp => ({
  platform: 'android',
  version,
  build,
});

const decide = (raw: Record<string, unknown>, app: InstalledApp) =>
  evaluatePolicy(normalizePolicy(raw)!.policy, app);

describe('parseVersion / compareVersions', () => {
  it.each([
    ['1.0.0', '1.0.0', 0],
    ['1.0.1', '1.0.0', 1],
    ['1.0.0', '1.0.1', -1],
    ['1.2.0', '1.0.1', 1],
    // Numeric, not lexicographic: a string compare gets every one of these wrong.
    ['2.10.0', '2.9.9', 1],
    ['10.0.0', '9.99.99', 1],
    ['1.0.10', '1.0.9', 1],
    // Missing segments are zero.
    ['2.2', '2.2.0', 0],
    ['3', '2.99.99', 1],
    ['v2.2.4', '2.2.4', 0],
  ])('%s vs %s -> %d', (a, b, expected) => {
    expect(compareVersions(parseVersion(a)!, parseVersion(b)!)).toBe(expected);
  });

  it.each([null, undefined, '', ' ', 'abc', '2.2.4-beta', '2.2.4.1', '1..2', '-1.0.0', 2, {}])(
    'rejects %p',
    input => {
      expect(parseVersion(input)).toBeNull();
    }
  );

  it('parses build numbers as positive integers only', () => {
    expect(parseBuildNumber('142')).toBe(142);
    expect(parseBuildNumber(142)).toBe(142);
    expect(parseBuildNumber('0')).toBeNull();
    expect(parseBuildNumber('1.2')).toBeNull();
    expect(parseBuildNumber('')).toBeNull();
    expect(parseBuildNumber(null)).toBeNull();
  });
});

describe('evaluatePolicy: the spec table', () => {
  it.each([
    ['1.0.0', '1.0.0', 'allowed'],
    ['1.0.1', '1.0.0', 'allowed'],
    ['1.0.0', '1.0.1', 'blocked'],
    ['1.2.0', '1.0.1', 'allowed'],
  ])('installed %s, minimum %s -> %s', (installed, minimum, status) => {
    for (const app of [ios(installed), android(installed)]) {
      const decision = decide(
        row({ ios_minimum_version: minimum, android_minimum_version: minimum }),
        app
      );
      expect(decision.status).toBe(status);
    }
  });
});

describe('evaluatePolicy: platforms are independent', () => {
  const policy = row({ ios_minimum_version: '2.0.0', android_minimum_version: '1.0.0' });

  it('blocks iOS on 1.5.0 while Android 1.5.0 is allowed', () => {
    expect(decide(policy, ios('1.5.0')).status).toBe('blocked');
    expect(decide(policy, android('1.5.0')).status).toBe('allowed');
  });

  it('reports the platform-specific minimum', () => {
    expect(decide(policy, ios('1.5.0')).minimumVersion).toBe('2.0.0');
    expect(decide(policy, android('1.5.0')).minimumVersion).toBe('1.0.0');
  });

  it('a platform with no minimum is never blocked', () => {
    const iosOnly = row({ ios_minimum_version: '2.0.0', android_minimum_version: null });
    expect(decide(iosOnly, android('0.1.0'))).toMatchObject({ status: 'allowed', reason: 'no_minimum' });
  });
});

describe('evaluatePolicy: build numbers', () => {
  it('blocks below the minimum build even when the version is equal', () => {
    const policy = row({ ios_minimum_version: '2.0.0', ios_minimum_build: 150 });
    expect(decide(policy, ios('2.0.0', '149'))).toMatchObject({
      status: 'blocked',
      reason: 'below_minimum_build',
    });
    expect(decide(policy, ios('2.0.0', '150')).status).toBe('allowed');
  });

  it('fails open when the installed build is unreadable', () => {
    const policy = row({ ios_minimum_version: null, ios_minimum_build: 150 });
    expect(decide(policy, ios('2.0.0', null)).status).toBe('allowed');
    expect(decide(policy, ios('2.0.0', 'abc')).status).toBe('allowed');
  });
});

describe('fail-open safety rules', () => {
  it('no policy at all -> allowed', () => {
    expect(evaluatePolicy(null, ios('0.0.1'))).toMatchObject({ status: 'allowed', reason: 'no_policy' });
  });

  it('force_update_enabled must be exactly true', () => {
    for (const value of [false, 'true', 1, null, undefined]) {
      expect(decide(row({ force_update_enabled: value, ios_minimum_version: '2.0.0' }), ios('1.0.0')))
        .toMatchObject({ status: 'allowed', reason: 'enforcement_disabled' });
    }
  });

  it('unknown installed version -> allowed', () => {
    expect(decide(row(), ios(null)).reason).toBe('installed_version_unknown');
    expect(decide(row(), ios('weird-build')).status).toBe('allowed');
  });

  it('a typo minimum above latest is dropped, not enforced', () => {
    const normalized = normalizePolicy(row({ ios_minimum_version: '22.0.0', ios_latest_version: '2.3.0' }))!;
    expect(normalized.issues).toContain('ios_minimum_version:above_latest');
    expect(evaluatePolicy(normalized.policy, ios('2.2.4')).status).toBe('allowed');
  });

  it('a minimum without a latest version is dropped', () => {
    const normalized = normalizePolicy(row({ android_latest_version: null }))!;
    expect(normalized.issues).toContain('android_minimum_version:latest_missing');
    expect(evaluatePolicy(normalized.policy, android('0.0.1')).status).toBe('allowed');
  });

  it('unparseable minimum is dropped and reported', () => {
    const normalized = normalizePolicy(row({ ios_minimum_version: 'two point three' }))!;
    expect(normalized.issues).toContain('ios_minimum_version:unparseable');
    expect(evaluatePolicy(normalized.policy, ios('0.0.1')).status).toBe('allowed');
  });

  it.each([null, undefined, 'policy', 42, [], [row()]])('non-object row %p normalizes to null', raw => {
    expect(normalizePolicy(raw)).toBeNull();
  });

  it('trims and caps the update message', () => {
    expect(normalizePolicy(row({ update_message: '   ' }))!.policy.updateMessage).toBeNull();
    expect(normalizePolicy(row({ update_message: 'x'.repeat(500) }))!.policy.updateMessage).toHaveLength(300);
  });
});
