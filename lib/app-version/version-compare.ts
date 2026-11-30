/**
 * Numeric version parsing and comparison for the mandatory-update gate.
 *
 * Store versions here are plain `major.minor.patch` (app.json `version`, which
 * EAS writes into CFBundleShortVersionString / versionName). Comparison is
 * numeric per segment, never a string compare: "2.10.0" is newer than "2.9.9",
 * and "2.2" equals "2.2.0".
 *
 * Anything that is not 1–3 dot-separated non-negative integers parses to
 * null. Callers treat null as "unknown" and fail OPEN: an unparseable version
 * must never lock anyone out.
 */

export type ParsedVersion = readonly [major: number, minor: number, patch: number];

// Optional leading "v", 1–3 numeric segments. Each segment is capped at 6
// digits so a typo like "2.20000000000" can't become an unsafe integer.
const VERSION_PATTERN = /^v?(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?$/;

export function parseVersion(input: unknown): ParsedVersion | null {
  if (typeof input !== 'string') return null;
  const match = VERSION_PATTERN.exec(input.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** -1 if a < b, 0 if equal, 1 if a > b. */
export function compareVersions(a: ParsedVersion, b: ParsedVersion): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function formatVersion(v: ParsedVersion): string {
  return `${v[0]}.${v[1]}.${v[2]}`;
}

/**
 * Native build numbers (iOS CFBundleVersion, Android versionCode) as a
 * positive integer, or null when absent or not a plain integer.
 */
export function parseBuildNumber(input: unknown): number | null {
  if (typeof input === 'number') {
    return Number.isSafeInteger(input) && input > 0 ? input : null;
  }
  if (typeof input !== 'string' || !/^\d{1,9}$/.test(input.trim())) return null;
  const n = Number(input.trim());
  return n > 0 ? n : null;
}
