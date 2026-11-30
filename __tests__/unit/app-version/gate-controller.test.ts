/**
 * Startup / resume behavior of the mandatory-update gate
 * (lib/app-version/gate-controller.ts), driven with in-memory fakes.
 */

import {
  AppVersionGateController,
  type AppVersionEvent,
  type GateDeps,
} from '../../../lib/app-version/gate-controller';
import type { InstalledApp } from '../../../lib/app-version/policy';
import type { CachedPolicy, LastBlocked } from '../../../lib/app-version/policy-service';

const policyRow = (overrides: Record<string, unknown> = {}) => ({
  ios_minimum_version: '2.3.0',
  ios_latest_version: '2.3.0',
  ios_minimum_build: null,
  android_minimum_version: '2.3.0',
  android_latest_version: '2.3.0',
  android_minimum_build: null,
  force_update_enabled: true,
  update_message: null,
  updated_at: '2026-11-30T12:00:00Z',
  ...overrides,
});
const BLOCKS_2_2_4 = policyRow();
const ALLOWS_2_2_4 = policyRow({ ios_minimum_version: '2.2.0', android_minimum_version: '2.2.0' });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Harness {
  controller: AppVersionGateController;
  events: { event: AppVersionEvent; props: Record<string, unknown> }[];
  storage: { cache: CachedPolicy | null; lastBlocked: LastBlocked | null };
  fetchPolicy: jest.Mock;
  clock: { now: number };
  named: (event: AppVersionEvent) => Record<string, unknown>[];
}

function setup(
  opts: {
    installed?: Partial<InstalledApp>;
    fetch?: () => Promise<unknown>;
    cache?: unknown;
    lastBlocked?: LastBlocked | null;
    startupWaitMs?: number;
  } = {}
): Harness {
  const clock = { now: 1_000_000 };
  const storage = {
    cache: opts.cache !== undefined ? { raw: opts.cache, fetchedAt: clock.now - 1000 } : null,
    lastBlocked: opts.lastBlocked ?? null,
  };
  const events: Harness['events'] = [];
  const fetchPolicy = jest.fn(opts.fetch ?? (() => Promise.resolve(ALLOWS_2_2_4)));
  const deps: GateDeps = {
    installed: { platform: 'ios', version: '2.2.4', build: '131', ...opts.installed },
    fetchPolicy,
    readCache: async () => storage.cache,
    writeCache: async raw => {
      storage.cache = { raw, fetchedAt: clock.now };
    },
    readLastBlocked: async () => storage.lastBlocked,
    writeLastBlocked: async value => {
      storage.lastBlocked = value;
    },
    track: (event, props) => events.push({ event, props }),
    now: () => clock.now,
    startupWaitMs: opts.startupWaitMs ?? 30,
    resumeRecheckMs: 5 * 60 * 1000,
  };
  const controller = new AppVersionGateController(deps);
  return {
    controller,
    events,
    storage,
    fetchPolicy,
    clock,
    named: e => events.filter(x => x.event === e).map(x => x.props),
  };
}

describe('startup', () => {
  it('starts in `checking` so nothing mounts before a decision', () => {
    expect(setup().controller.getState().status).toBe('checking');
  });

  it('installed == minimum: allowed, cached, and reported', async () => {
    const h = setup({ fetch: async () => policyRow({ ios_minimum_version: '2.2.4' }) });
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'remote' });
    expect(h.storage.cache?.raw).toMatchObject({ ios_minimum_version: '2.2.4' });
    expect(h.events.map(e => e.event)).toEqual(['app_version_check_started', 'app_version_check_completed']);
    expect(h.named('app_version_check_completed')[0]).toMatchObject({
      installed_version: '2.2.4',
      build_number: '131',
      minimum_version: '2.2.4',
      enforced: false,
      policy_source: 'remote',
      trigger: 'startup',
    });
  });

  it('installed below minimum: blocked, APP_UPDATE_REQUIRED, marker stored', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('blocked');
    expect(h.named('app_update_required')).toHaveLength(1);
    expect(h.named('app_update_required')[0]).toMatchObject({
      installed_version: '2.2.4',
      minimum_version: '2.3.0',
      enforced: true,
      decision_reason: 'below_minimum_version',
    });
    expect(h.storage.lastBlocked).toMatchObject({ version: '2.2.4', build: '131', minimumVersion: '2.3.0' });
  });

  it('applies the policy of the running platform only', async () => {
    const row = policyRow({ ios_minimum_version: '2.2.0', android_minimum_version: '2.3.0' });
    const iosH = setup({ fetch: async () => row });
    const androidH = setup({ fetch: async () => row, installed: { platform: 'android' } });
    await Promise.all([iosH.controller.start(), androidH.controller.start()]);
    expect(iosH.controller.getState().status).toBe('allowed');
    expect(androidH.controller.getState().status).toBe('blocked');
  });

  it('kill switch: force_update_enabled=false never blocks', async () => {
    const h = setup({ fetch: async () => policyRow({ force_update_enabled: false }) });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('allowed');
  });

  it('no policy row: allowed, and "no policy" is cached', async () => {
    const h = setup({ fetch: async () => null, cache: BLOCKS_2_2_4 });
    await h.controller.start();
    // The cached block applied first, then the remote "no policy" lifted it.
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'remote' });
    expect(h.storage.cache?.raw).toBeNull();
  });

  it('start() is idempotent (StrictMode / remount)', async () => {
    const h = setup();
    await Promise.all([h.controller.start(), h.controller.start()]);
    await h.controller.start();
    expect(h.fetchPolicy).toHaveBeenCalledTimes(1);
    expect(h.named('app_version_check_started')).toHaveLength(1);
  });
});

describe('network failure and cache', () => {
  it('fetch fails, no cache: fail open (allowed) and report the failure', async () => {
    const h = setup({ fetch: () => Promise.reject({ code: 'network_error' }) });
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'none' });
    expect(h.named('app_version_check_failed')[0]).toMatchObject({
      error: 'network_error',
      has_cached_policy: false,
      fallback_source: 'none',
    });
  });

  it('fetch fails, cache blocks: stays blocked (an offline device is not a bypass)', async () => {
    const h = setup({ fetch: () => Promise.reject({ code: 'timeout' }), cache: BLOCKS_2_2_4 });
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ status: 'blocked', source: 'cache' });
  });

  it('fetch fails, cache allows: allowed from cache', async () => {
    const h = setup({ fetch: () => Promise.reject({ code: 'http_503' }), cache: ALLOWS_2_2_4 });
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'cache' });
  });

  it('a cached block applies BEFORE the network answers', async () => {
    const remote = deferred<unknown>();
    const h = setup({ fetch: () => remote.promise, cache: BLOCKS_2_2_4 });
    const done = h.controller.start();
    await flush();
    expect(h.controller.getState()).toMatchObject({ status: 'blocked', source: 'cache' });
    // Policy was lowered since the cache was written: remote lifts the block.
    remote.resolve(ALLOWS_2_2_4);
    await done;
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'remote' });
    expect(h.named('app_update_gate_cleared')[0]).toMatchObject({ reason: 'policy_changed' });
  });

  it('a cached "allowed" mounts the app at once, without waiting on the network', async () => {
    // Long wait on purpose: the decision must not come from the timeout.
    const remote = deferred<unknown>();
    const h = setup({ fetch: () => remote.promise, cache: ALLOWS_2_2_4, startupWaitMs: 60_000 });
    const done = h.controller.start();
    await flush();
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'cache' });
    // The remote answer still applies to the running app: here, a raised minimum.
    remote.resolve(BLOCKS_2_2_4);
    await done;
    expect(h.controller.getState()).toMatchObject({ status: 'blocked', source: 'remote' });
    expect(h.named('app_update_required')).toHaveLength(1);
  });

  it('slow network: does not hang startup, then enforces when the answer arrives', async () => {
    const remote = deferred<unknown>();
    const h = setup({ fetch: () => remote.promise, startupWaitMs: 20 });
    const done = h.controller.start();
    await sleep(40);
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'none' });
    remote.resolve(BLOCKS_2_2_4);
    await done;
    expect(h.controller.getState()).toMatchObject({ status: 'blocked', source: 'remote' });
    expect(h.named('app_update_required')).toHaveLength(1);
  });

  it('a malformed response is a failure, never a block', async () => {
    const h = setup({ fetch: async () => 'not a row' });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('allowed');
    expect(h.named('app_version_check_failed')[0]).toMatchObject({ error: 'malformed_policy' });
  });

  it('a typo minimum (above latest) is reported and not enforced', async () => {
    const h = setup({ fetch: async () => policyRow({ ios_minimum_version: '22.0.0', ios_latest_version: '2.3.0' }) });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('allowed');
    expect(h.named('app_version_check_completed')[0].policy_issues).toEqual([
      'ios_minimum_version:above_latest',
    ]);
  });
});

describe('resume', () => {
  it('blocked user returns from the store WITHOUT updating: re-checked, still blocked', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    await h.controller.start();
    await h.controller.onResume();
    expect(h.fetchPolicy).toHaveBeenCalledTimes(2);
    expect(h.controller.getState().status).toBe('blocked');
    // One "required" per block, not one per resume.
    expect(h.named('app_update_required')).toHaveLength(1);
    expect(h.named('app_version_check_started').map(p => p.trigger)).toEqual(['startup', 'resume']);
  });

  it('blocked + offline on resume: stays blocked', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    await h.controller.start();
    h.fetchPolicy.mockImplementation(() => Promise.reject({ code: 'network_error' }));
    await h.controller.onResume();
    expect(h.controller.getState().status).toBe('blocked');
  });

  it('policy lowered while blocked: resume lifts the gate in-process', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    await h.controller.start();
    h.fetchPolicy.mockImplementation(async () => ALLOWS_2_2_4);
    await h.controller.onResume();
    expect(h.controller.getState().status).toBe('allowed');
    expect(h.named('app_update_gate_cleared')[0]).toMatchObject({ reason: 'policy_changed', trigger: 'resume' });
    expect(h.storage.lastBlocked).toBeNull();
  });

  it('minimum raised mid-session reaches a running app on resume (throttled)', async () => {
    const h = setup();
    await h.controller.start();
    h.fetchPolicy.mockImplementation(async () => BLOCKS_2_2_4);

    h.clock.now += 60 * 1000;
    await h.controller.onResume();
    expect(h.fetchPolicy).toHaveBeenCalledTimes(1); // within 5 min: skipped
    expect(h.controller.getState().status).toBe('allowed');

    h.clock.now += 5 * 60 * 1000;
    await h.controller.onResume();
    expect(h.fetchPolicy).toHaveBeenCalledTimes(2);
    expect(h.controller.getState().status).toBe('blocked');
  });

  it('a resume during the startup check joins it instead of fetching twice', async () => {
    const remote = deferred<unknown>();
    const h = setup({ fetch: () => remote.promise });
    const startup = h.controller.start();
    const resume = h.controller.onResume();
    remote.resolve(ALLOWS_2_2_4);
    await Promise.all([startup, resume]);
    expect(h.fetchPolicy).toHaveBeenCalledTimes(1);
  });
});

describe('returning after installing the update (new process, new binary)', () => {
  const marker: LastBlocked = { version: '2.2.4', build: '131', minimumVersion: '2.3.0', at: 1_000 };

  it('new binary meets the minimum: allowed and APP_UPDATE_GATE_CLEARED(app_updated)', async () => {
    const h = setup({
      installed: { version: '2.3.0', build: '140' },
      fetch: async () => BLOCKS_2_2_4,
      cache: BLOCKS_2_2_4,
      lastBlocked: marker,
    });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('allowed');
    expect(h.named('app_update_required')).toHaveLength(0);
    const cleared = h.named('app_update_gate_cleared');
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({
      reason: 'app_updated',
      previous_version: '2.2.4',
      previous_build: '131',
      installed_version: '2.3.0',
      build_number: '140',
    });
    expect(h.storage.lastBlocked).toBeNull();
  });

  it('cleared is reported even when offline, because the binary changed', async () => {
    const h = setup({
      installed: { version: '2.3.0', build: '140' },
      fetch: () => Promise.reject({ code: 'network_error' }),
      lastBlocked: marker,
    });
    await h.controller.start();
    expect(h.named('app_update_gate_cleared')[0]).toMatchObject({ reason: 'app_updated' });
  });

  it('same binary + fail-open (no policy reachable) is NOT reported as cleared', async () => {
    const h = setup({ fetch: () => Promise.reject({ code: 'network_error' }), lastBlocked: marker });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('allowed');
    expect(h.named('app_update_gate_cleared')).toHaveLength(0);
    expect(h.storage.lastBlocked).toEqual(marker);
  });

  it('an OTA update does not change the decision: same native version is still blocked', async () => {
    // The controller is only ever handed the NATIVE version (installed-app.ts);
    // an OTA bundle reporting a newer expoConfig.version has no input here.
    const h = setup({ installed: { version: '2.2.4', build: '131' }, fetch: async () => BLOCKS_2_2_4 });
    await h.controller.start();
    expect(h.controller.getState().status).toBe('blocked');
  });
});

describe('robustness', () => {
  it('a throwing analytics sink never affects the decision', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    (h.controller as unknown as { deps: GateDeps }).deps.track = () => {
      throw new Error('analytics down');
    };
    await h.controller.start();
    expect(h.controller.getState().status).toBe('blocked');
  });

  it('a throwing cache read falls through to the network', async () => {
    const h = setup({ fetch: async () => ALLOWS_2_2_4 });
    (h.controller as unknown as { deps: GateDeps }).deps.readCache = () => Promise.reject(new Error('disk'));
    await h.controller.start();
    expect(h.controller.getState()).toMatchObject({ status: 'allowed', source: 'remote' });
  });

  it('notifies subscribers on every transition', async () => {
    const h = setup({ fetch: async () => BLOCKS_2_2_4 });
    const seen: string[] = [];
    h.controller.subscribe(s => seen.push(s.status));
    await h.controller.start();
    expect(seen).toEqual(['blocked']);
  });
});
