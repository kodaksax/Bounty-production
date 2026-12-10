// lib/admin/supportHub.ts
//
// UX-10: the Support hub used to hard-code "Version 1.0.0", "Build 2024.11.26",
// "Environment Production", "API Status Operational", a 555 phone number and an
// email on a domain the product does not use. Every one of those was either
// false or unverifiable. This module is where the real values come from, and
// the rules they follow:
//
//  - Show what the running app can actually know (its own version, build,
//    environment and backend), or say "Unknown". Never a guessed default.
//  - A failed read of the ops-alert count is "couldn't check", never 0 and
//    never "Operational".

import { projectRefFromUrl } from '../config/env-guard';

export interface ConsoleInfoInput {
  /** Constants.nativeAppVersion || Constants.expoConfig?.version */
  version?: string | null;
  /** Constants.nativeBuildVersion || ios.buildNumber || android.versionCode */
  build?: string | number | null;
  /** process.env.EXPO_PUBLIC_ENVIRONMENT || extra.APP_ENV */
  environment?: string | null;
  /** process.env.EXPO_PUBLIC_SUPABASE_URL */
  supabaseUrl?: string | null;
}

export interface ConsoleInfoRow {
  id: 'version' | 'build' | 'environment' | 'backend';
  label: string;
  value: string;
}

export const UNKNOWN = 'Unknown';

const clean = (v: string | number | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s && s.toLowerCase() !== 'unknown' ? s : null;
};

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The "Admin panel info" rows, from what this running app can verify. */
export function consoleInfoRows(input: ConsoleInfoInput): ConsoleInfoRow[] {
  const environment = clean(input.environment);
  const ref = projectRefFromUrl(input.supabaseUrl);
  return [
    { id: 'version', label: 'App version', value: clean(input.version) ?? UNKNOWN },
    { id: 'build', label: 'Build', value: clean(input.build) ?? UNKNOWN },
    { id: 'environment', label: 'Environment', value: environment ? titleCase(environment) : UNKNOWN },
    // The backend this app is talking to is the real answer to "am I on prod?".
    { id: 'backend', label: 'Backend project', value: ref ?? UNKNOWN },
  ];
}

export type OpsAlertCountState =
  | { kind: 'loading' }
  | { kind: 'ok'; count: number }
  | { kind: 'error' };

export interface OpsAlertsRow {
  text: string;
  tone: 'ok' | 'warning' | 'error' | 'muted';
}

/** The "Open ops alerts" row. */
export function opsAlertsRow(state: OpsAlertCountState): OpsAlertsRow {
  if (state.kind === 'loading') return { text: 'Checking…', tone: 'muted' };
  if (state.kind === 'error') return { text: "Couldn't check ops alerts", tone: 'warning' };
  if (state.count <= 0) return { text: 'None open', tone: 'ok' };
  return {
    text: `${state.count} open`,
    tone: 'error',
  };
}
