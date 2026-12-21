/**
 * Test mode for the mandatory-update screen, for builds the real gate skips.
 *
 * Runs the real AppVersionGateController against an in-memory policy whose
 * minimum is one patch above the installed version, so the screen, the store
 * button, resume checks and recovery are the shipped code paths.
 *
 * It cannot be used to get past a real block:
 *   - it starts only in a build getGateExemption() already exempts, which no
 *     production build is. There is no flag, link or stored value to set.
 *   - it can only ADD a block; AppVersionGate always prefers the real
 *     controller when there is one.
 *
 * Nothing is fetched, cached or persisted, so force-quitting the app always
 * ends a test. Reported as `app_update_gate_test`, never as the real
 * app_version_check_* / app_update_* events.
 */

import { getBuildChannel } from '../config/env-guard';
import { analyticsService } from '../services/analytics-service';
import { AppVersionGateController } from './gate-controller';
import { getGateExemption, getInstalledApp } from './installed-app';
import type { InstalledApp } from './policy';
import { formatVersion, parseVersion } from './version-compare';

/** `now` blocks at once; `on_return` blocks the next time the app is reopened. */
export type SimulationMode = 'now' | 'on_return';

export interface GateSimulation {
  controller: AppVersionGateController;
  mode: SimulationMode;
}

export type SimulationStart = { started: true } | { started: false; reason: 'not_available' };

let simulation: GateSimulation | null = null;
let policyRow: Record<string, unknown> = {};
const listeners = new Set<() => void>();

function setSimulation(next: GateSimulation | null) {
  simulation = next;
  listeners.forEach(listener => listener());
}

function report(action: string) {
  void analyticsService.trackEvent('app_update_gate_test', {
    action,
    build_channel: getBuildChannel() || 'none',
    exemption: getGateExemption() ?? 'none',
  });
}

/** A policy that requires (or, lowered, accepts) the installed version. */
function simulatedPolicy(installed: InstalledApp, blocks: boolean): Record<string, unknown> {
  const [major, minor, patch] = parseVersion(installed.version) ?? [1, 0, 0];
  const current = formatVersion([major, minor, patch]);
  const next = formatVersion([major, minor, patch + 1]);
  return {
    [`${installed.platform}_minimum_version`]: blocks ? next : current,
    [`${installed.platform}_latest_version`]: next,
    force_update_enabled: true,
  };
}

export function isGateSimulationAvailable(): boolean {
  const exemption = getGateExemption();
  return exemption !== null && exemption !== 'not_native' && exemption !== 'expo_go';
}

export async function startGateSimulation(mode: SimulationMode): Promise<SimulationStart> {
  const native = isGateSimulationAvailable() ? getInstalledApp() : null;
  if (!native) return { started: false, reason: 'not_available' };
  // An unreadable version is never blocked, so give the test one that can be.
  const installed = parseVersion(native.version) ? native : { ...native, version: '1.0.0' };

  policyRow = simulatedPolicy(installed, mode === 'now');
  const controller = new AppVersionGateController({
    installed,
    fetchPolicy: async () => policyRow,
    readCache: async () => null,
    writeCache: async () => {},
    readLastBlocked: async () => null,
    writeLastBlocked: async () => {},
    track: event => report(event),
    resumeRecheckMs: 0,
  });
  // Decide before showing it: `checking` would unmount the app for a moment.
  await controller.start();
  if (mode === 'on_return') policyRow = simulatedPolicy(installed, true);
  report(`started_${mode}`);
  setSimulation({ controller, mode });
  return { started: true };
}

/** Lower the pretend minimum and re-check, as a resume would. */
export async function lowerSimulatedMinimum(): Promise<void> {
  const current = simulation;
  if (!current) return;
  policyRow = simulatedPolicy(current.controller.installed, false);
  await current.controller.onResume();
  endGateSimulation();
}

export function endGateSimulation(): void {
  if (!simulation) return;
  report('ended');
  setSimulation(null);
}

export const getGateSimulation = (): GateSimulation | null => simulation;

export function subscribeToGateSimulation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
