/**
 * State machine behind the mandatory-update gate (components/app-version).
 * Framework-free so every path can be unit tested with fakes.
 *
 * Startup:
 *   1. The gate starts in `checking` (the app tree is not mounted yet).
 *   2. A cached policy decides immediately, either way: a cached block blocks,
 *      and a cached "allowed" mounts the app without waiting on the network
 *      (a cold start used to wait up to startupWaitMs on every launch, even
 *      with enforcement off).
 *   3. The remote policy is fetched. With no cache (first launch, or the
 *      cache expired), the app waits for it up to startupWaitMs, then falls
 *      back to "allowed" so startup never hangs. The remote answer is always
 *      applied when it arrives, blocking a running app if it must.
 *   4. A failed fetch keeps whatever was decided; it never turns "allowed"
 *      into "blocked" by itself.
 * Resume (AppState -> active):
 *   - While blocked: always re-check (the user may be back from the store,
 *     or the policy may have been lowered).
 *   - While allowed: re-check at most once per resumeRecheckMs, so a minimum
 *     raised mid-session still reaches a running app.
 *
 * A store update replaces the binary and restarts the process, so the new
 * version is read fresh on the next cold start; nothing here tries to detect
 * an install in-process.
 */

import {
  evaluatePolicy,
  normalizePolicy,
  type GateDecision,
  type InstalledApp,
} from './policy';
import type { CachedPolicy, LastBlocked } from './policy-service';

export type GateStatus = 'checking' | 'allowed' | 'blocked';
export type PolicySource = 'remote' | 'cache' | 'none';
export type CheckTrigger = 'startup' | 'resume';

export interface GateState {
  status: GateStatus;
  decision: GateDecision | null;
  source: PolicySource;
}

export const APP_VERSION_EVENTS = {
  APP_VERSION_CHECK_STARTED: 'app_version_check_started',
  APP_VERSION_CHECK_COMPLETED: 'app_version_check_completed',
  APP_VERSION_CHECK_FAILED: 'app_version_check_failed',
  APP_UPDATE_REQUIRED: 'app_update_required',
  APP_UPDATE_BUTTON_CLICKED: 'app_update_button_clicked',
  APP_UPDATE_STORE_OPENED: 'app_update_store_opened',
  APP_UPDATE_GATE_CLEARED: 'app_update_gate_cleared',
} as const;

export type AppVersionEvent = (typeof APP_VERSION_EVENTS)[keyof typeof APP_VERSION_EVENTS];

export interface GateDeps {
  installed: InstalledApp;
  fetchPolicy: () => Promise<unknown | null>;
  readCache: () => Promise<CachedPolicy | null>;
  writeCache: (raw: unknown | null) => Promise<void>;
  readLastBlocked: () => Promise<LastBlocked | null>;
  writeLastBlocked: (value: LastBlocked | null) => Promise<void>;
  track: (event: AppVersionEvent, properties: Record<string, unknown>) => void;
  now?: () => number;
  /** How long a cold start waits on the network before using the cache. */
  startupWaitMs?: number;
  /** Minimum gap between re-checks on resume while allowed. */
  resumeRecheckMs?: number;
}

export const DEFAULT_STARTUP_WAIT_MS = 2500;
export const DEFAULT_RESUME_RECHECK_MS = 5 * 60 * 1000;

const TIMED_OUT = Symbol('timed_out');

type RemoteResult = { ok: true; raw: unknown | null } | { ok: false; error: string };

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' && code ? code : 'unknown_error';
}

export class AppVersionGateController {
  private state: GateState = { status: 'checking', decision: null, source: 'none' };
  private readonly listeners = new Set<(state: GateState) => void>();
  private inFlight: Promise<void> | null = null;
  private started = false;
  private lastCheckAt = 0;
  private lastBlockedResolved = false;
  private readonly now: () => number;
  private readonly startupWaitMs: number;
  private readonly resumeRecheckMs: number;

  constructor(private readonly deps: GateDeps) {
    this.now = deps.now ?? Date.now;
    this.startupWaitMs = deps.startupWaitMs ?? DEFAULT_STARTUP_WAIT_MS;
    this.resumeRecheckMs = deps.resumeRecheckMs ?? DEFAULT_RESUME_RECHECK_MS;
  }

  getState(): GateState {
    return this.state;
  }

  get installed(): InstalledApp {
    return this.deps.installed;
  }

  subscribe(listener: (state: GateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Idempotent: a second call (e.g. a StrictMode re-run) joins the first. */
  start(): Promise<void> {
    if (this.started) return this.inFlight ?? Promise.resolve();
    this.started = true;
    return this.run('startup');
  }

  onResume(): Promise<void> {
    if (!this.started) return this.start();
    if (this.inFlight) return this.inFlight;
    const sinceLast = this.now() - this.lastCheckAt;
    if (this.state.status !== 'blocked' && sinceLast < this.resumeRecheckMs) {
      return Promise.resolve();
    }
    return this.run('resume');
  }

  /** Analytics hook for the update screen's button. */
  track(event: AppVersionEvent, extra: Record<string, unknown> = {}): void {
    this.emit(event, { ...this.decisionProps(this.state.decision), ...extra });
  }

  private run(trigger: CheckTrigger): Promise<void> {
    const promise = this.check(trigger)
      .catch(() => {
        // check() handles its own failures; this only guards against a bug
        // leaving the gate stuck in `checking`.
        if (this.state.status === 'checking') {
          this.setState({ status: 'allowed', decision: null, source: 'none' });
        }
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = null;
      });
    this.inFlight = promise;
    return promise;
  }

  private async check(trigger: CheckTrigger): Promise<void> {
    const startedAt = this.now();
    this.lastCheckAt = startedAt;
    const { installed } = this.deps;

    this.emit(APP_VERSION_EVENTS.APP_VERSION_CHECK_STARTED, {
      trigger,
      installed_version: installed.version,
      build_number: installed.build,
    });

    let cached: CachedPolicy | null = null;
    try {
      cached = await this.deps.readCache();
    } catch {
      cached = null;
    }
    const cachedDecision = cached
      ? evaluatePolicy(normalizePolicy(cached.raw)?.policy ?? null, installed)
      : null;

    // A cached decision applies at once. A block: no window where an
    // unsupported binary reaches the app while the network is slow. An
    // "allowed": no network wait on every cold start; the remote answer below
    // still blocks the running app if the policy changed since.
    if (trigger === 'startup' && cachedDecision) {
      await this.apply(cachedDecision, 'cache', trigger);
    }

    const remote: Promise<RemoteResult> = this.deps.fetchPolicy().then(
      raw => ({ ok: true as const, raw }),
      e => ({ ok: false as const, error: errorCode(e) })
    );

    let result: RemoteResult;
    if (this.state.status === 'checking') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        remote,
        new Promise<typeof TIMED_OUT>(resolve => {
          timer = setTimeout(() => resolve(TIMED_OUT), this.startupWaitMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (raced === TIMED_OUT) {
        await this.applyFallback(cachedDecision, trigger);
        result = await remote;
      } else {
        result = raced;
      }
    } else {
      result = await remote;
    }

    if (result.ok) {
      const normalized = result.raw === null ? { policy: null, issues: [] } : normalizePolicy(result.raw);
      if (normalized) {
        await this.deps.writeCache(result.raw).catch(() => {});
        const decision = evaluatePolicy(normalized.policy, installed);
        this.emit(APP_VERSION_EVENTS.APP_VERSION_CHECK_COMPLETED, {
          ...this.decisionProps(decision),
          trigger,
          policy_source: 'remote',
          duration_ms: this.now() - startedAt,
          ...(normalized.issues.length ? { policy_issues: normalized.issues } : {}),
        });
        await this.apply(decision, 'remote', trigger);
        return;
      }
      result = { ok: false, error: 'malformed_policy' };
    }

    // Fetch failed: keep the current decision; if none yet, fall back.
    const fallbackSource: PolicySource =
      this.state.status !== 'checking' ? this.state.source : cachedDecision ? 'cache' : 'none';
    this.emit(APP_VERSION_EVENTS.APP_VERSION_CHECK_FAILED, {
      trigger,
      error: result.error,
      installed_version: installed.version,
      build_number: installed.build,
      has_cached_policy: !!cached,
      fallback_source: fallbackSource,
      duration_ms: this.now() - startedAt,
    });
    if (this.state.status === 'checking') {
      await this.applyFallback(cachedDecision, trigger);
    }
  }

  private async applyFallback(cachedDecision: GateDecision | null, trigger: CheckTrigger) {
    if (cachedDecision) {
      await this.apply(cachedDecision, 'cache', trigger);
    } else {
      await this.apply(evaluatePolicy(null, this.deps.installed), 'none', trigger);
    }
  }

  private async apply(decision: GateDecision, source: PolicySource, trigger: CheckTrigger) {
    const previous = this.state.status;
    this.setState({ status: decision.status, decision, source });
    const { installed } = this.deps;

    if (decision.status === 'blocked') {
      if (previous !== 'blocked') {
        this.emit(APP_VERSION_EVENTS.APP_UPDATE_REQUIRED, {
          ...this.decisionProps(decision),
          trigger,
          policy_source: source,
        });
        this.lastBlockedResolved = false;
        await this.deps
          .writeLastBlocked({
            version: installed.version,
            build: installed.build,
            minimumVersion: decision.minimumVersion,
            at: this.now(),
          })
          .catch(() => {});
      }
      return;
    }

    if (previous === 'blocked') {
      // Lifted in-process: the binary can't change without a restart, so the
      // policy did.
      this.emit(APP_VERSION_EVENTS.APP_UPDATE_GATE_CLEARED, {
        ...this.decisionProps(decision),
        reason: 'policy_changed',
        trigger,
        policy_source: source,
      });
      this.lastBlockedResolved = true;
      await this.deps.writeLastBlocked(null).catch(() => {});
      return;
    }

    if (this.lastBlockedResolved) return;
    let last: LastBlocked | null = null;
    try {
      last = await this.deps.readLastBlocked();
    } catch {
      last = null;
    }
    if (!last) {
      this.lastBlockedResolved = true;
      return;
    }
    const binaryChanged = last.version !== installed.version || last.build !== installed.build;
    // A fail-open decision (no policy reachable) on the same binary is not
    // evidence the gate cleared; wait for a remote answer or a new binary.
    if (!binaryChanged && source !== 'remote') return;
    this.emit(APP_VERSION_EVENTS.APP_UPDATE_GATE_CLEARED, {
      ...this.decisionProps(decision),
      reason: binaryChanged ? 'app_updated' : 'policy_changed',
      previous_version: last.version,
      previous_build: last.build,
      previous_minimum_version: last.minimumVersion,
      blocked_for_ms: Math.max(0, this.now() - last.at),
      trigger,
      policy_source: source,
    });
    this.lastBlockedResolved = true;
    await this.deps.writeLastBlocked(null).catch(() => {});
  }

  private decisionProps(decision: GateDecision | null): Record<string, unknown> {
    const { installed } = this.deps;
    return {
      installed_version: installed.version,
      build_number: installed.build,
      minimum_version: decision?.minimumVersion ?? null,
      latest_version: decision?.latestVersion ?? null,
      minimum_build: decision?.minimumBuild ?? null,
      enforced: decision?.status === 'blocked',
      decision_reason: decision?.reason ?? null,
    };
  }

  private emit(event: AppVersionEvent, properties: Record<string, unknown>) {
    try {
      this.deps.track(event, properties);
    } catch {
      // Analytics must never affect the gate.
    }
  }

  private setState(next: GateState) {
    this.state = next;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next);
      } catch {
        // A broken listener must not stop the others.
      }
    }
  }
}
