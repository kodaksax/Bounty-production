/**
 * Which applications this person has been told about, and which they have
 * looked at, on this device. Kept per user so it survives a restart: without
 * it, reopening the app would announce the same people again.
 *
 * `announced` stops a second banner. `seen` takes a person off the My jobs
 * badge; it is set when their row or page has been on screen, the same moment
 * `application_viewed` counts (hooks/useApplicationListViews.ts,
 * hooks/useApplicationDecisionVisit.ts).
 *
 * Deliberately not `bounty_requests.poster_interacted_at`: that column means
 * the poster replied, and the expiry sweep relies on it.
 *
 * Plain module state so code outside React can report a view, and so the
 * foreground push handler (lib/services/notification-service.ts) can ask
 * whether the in-app banner has it covered.
 */
import { storage } from '../storage';

const key = (userId: string) => `BE:applicationAlerts:${userId}`;

/** Newest ids kept; far more than anyone has waiting at once. */
const MAX_IDS = 300;

interface AlertState {
  userId: string;
  announced: Set<string>;
  seen: Set<string>;
  /** Nothing was stored yet: this device has never shown these alerts. */
  firstRun: boolean;
}

let state: AlertState | null = null;
/** Reported before the stored state was read, e.g. by the push tap that opened the app. */
let early = new Set<string>();
let earlyAnnounced = new Set<string>();
const seenListeners = new Set<() => void>();
const checkListeners = new Set<() => void>();
let bannerReady = false;

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

function save() {
  if (!state) return;
  const { userId, announced, seen } = state;
  void storage.setItem(
    key(userId),
    JSON.stringify({
      announced: [...announced].slice(-MAX_IDS),
      seen: [...seen].slice(-MAX_IDS),
    })
  );
}

export async function loadAlertState(userId: string): Promise<AlertState> {
  if (state?.userId === userId) return state;
  let stored: { announced?: unknown; seen?: unknown } | null = null;
  try {
    const raw = await storage.getItem(key(userId));
    stored = raw ? JSON.parse(raw) : null;
  } catch {
    stored = null;
  }
  // A second caller may have loaded it while this one was reading.
  if (state?.userId === userId) return state;
  state = {
    userId,
    announced: new Set([...ids(stored?.announced), ...earlyAnnounced]),
    seen: new Set([...ids(stored?.seen), ...early]),
    firstRun: stored === null,
  };
  early = new Set();
  earlyAnnounced = new Set();
  return state;
}

/** Signed out, or another account signed in. */
export function clearAlertState(): void {
  state = null;
  early = new Set();
}

export function markAnnounced(requestIds: readonly string[]): void {
  if (!state) {
    for (const id of requestIds) earlyAnnounced.add(id);
    return;
  }
  for (const id of requestIds) state.announced.add(id);
  state.firstRun = false;
  save();
}

/** The poster has had this application on screen. */
export function markApplicationSeen(requestId: string): void {
  const seen = state ? state.seen : early;
  if (seen.has(requestId)) return;
  seen.add(requestId);
  save();
  seenListeners.forEach(fn => fn());
}

export function getSeenApplications(): ReadonlySet<string> {
  return state ? state.seen : early;
}

export function subscribeToSeenApplications(listener: () => void): () => void {
  seenListeners.add(listener);
  return () => {
    seenListeners.delete(listener);
  };
}

/** A push arrived while the app is open: a second signal, in case Realtime is down. */
export function requestApplicationCheck(): void {
  checkListeners.forEach(fn => fn());
}

export function onApplicationCheckRequested(listener: () => void): () => void {
  checkListeners.add(listener);
  return () => {
    checkListeners.delete(listener);
  };
}

export function setApplicationBannerReady(ready: boolean): void {
  bannerReady = ready;
}

/**
 * Whether the in-app banner will announce what this push is about, so the
 * system banner and sound would only say it twice. The push still reaches the
 * notification list. Only ever asked while the app is in the foreground.
 */
export function inAppBannerCovers(data: unknown): boolean {
  const type = (data as { type?: unknown } | null | undefined)?.type;
  return bannerReady && (type === 'application' || type === 'acceptance');
}
