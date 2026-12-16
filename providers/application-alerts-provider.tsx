/**
 * Tells a poster the moment someone applies, whatever screen they are on, and
 * tells a hunter when they are chosen.
 *
 * My Jobs used to be the only listener for applications, and it isn't mounted
 * while the poster is on Home; the bell waits for the push worker to write a
 * notification. This sits at the root instead and watches `bounty_requests`
 * itself. An event is only a signal: each one re-reads the saved applications
 * (lib/services/application-alert-service.ts), so what is shown is what is in
 * the database, and a repeated or missed event changes nothing.
 *
 * The same read runs after a reconnect, on return to the app, and when a push
 * arrives in the foreground. It needs neither push permission nor the push
 * worker.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState } from 'react-native';
import { useRealtimeRefresh } from '../hooks/useRealtimeRefresh';
import { useValidUserId } from '../hooks/useValidUserId';
import {
  countByBounty,
  enqueueAlert,
  newApplications,
  pruneAlerts,
  type AlertItem,
  type ApplicationAlert,
  type PendingApplication,
} from '../lib/applications/application-alerts';
import {
  ApplicationAlertsContext,
  type ApplicationAlertsValue,
} from '../lib/applications/application-alerts-context';
import {
  clearAlertState,
  getSeenApplications,
  loadAlertState,
  markAnnounced,
  onApplicationCheckRequested,
  setApplicationBannerReady,
  subscribeToSeenApplications,
} from '../lib/applications/application-alert-store';
import { useNotifications } from '../lib/context/notification-context';
import { fetchApplicationSnapshot } from '../lib/services/application-alert-service';
import { notificationService } from '../lib/services/notification-service';
import { fetchPublicPeople, type PublicPerson } from '../lib/services/public-names';

/** A read that failed is tried again this many times, this far apart. */
const RETRY_MS = 5000;
const MAX_RETRIES = 3;

/** The Notifications setting for marketplace activity; on unless turned off. */
async function inAppAlertsAllowed(): Promise<boolean> {
  const prefs = await notificationService.getChannelPreferences();
  return prefs['marketplace:in_app'] !== false;
}

export function ApplicationAlertsProvider({ children }: { children: React.ReactNode }) {
  const userId = useValidUserId();
  const { notifications, markAsRead } = useNotifications();
  const [pending, setPending] = useState<PendingApplication[]>([]);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const [queue, setQueue] = useState<ApplicationAlert[]>([]);

  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const seqRef = useRef(0);
  const retryRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; left: number }>({
    timer: null,
    left: MAX_RETRIES,
  });

  const check = useCallback(async () => {
    const uid = userIdRef.current;
    if (!uid) return;
    const retry = retryRef.current;
    if (retry.timer) clearTimeout(retry.timer);
    retry.timer = null;
    const seq = ++seqRef.current;
    const current = () => seq === seqRef.current && userIdRef.current === uid;

    try {
      const [snapshot, stored] = await Promise.all([
        fetchApplicationSnapshot(uid),
        loadAlertState(uid),
      ]);
      if (!current()) return;
      retry.left = MAX_RETRIES;
      setPending(snapshot.pending);
      setSeen(new Set(getSeenApplications()));

      // Nobody is looking. The check on return to the app announces it then.
      if (AppState.currentState !== 'active') return;

      const applied = newApplications(snapshot.pending, stored.seen).filter(
        a => !stored.announced.has(a.id)
      );
      const chosen = snapshot.chosen.filter(a => !stored.announced.has(a.id));
      const silent = stored.firstRun;
      // Before anything else is awaited, so a second check can't repeat it.
      if (silent || applied.length > 0 || chosen.length > 0) {
        markAnnounced([...applied, ...chosen].map(a => a.id));
      }
      // First time on this device: what was already there isn't new. It still
      // counts on the badge until it is looked at.
      if (silent || (applied.length === 0 && chosen.length === 0)) return;

      const [people, allowed] = await Promise.all([
        fetchPublicPeople([
          ...applied.map(a => a.hunterId),
          ...chosen.map(a => a.posterId),
        ]).catch(() => new Map<string, PublicPerson>()),
        inAppAlertsAllowed(),
      ]);
      if (userIdRef.current !== uid) return;
      setApplicationBannerReady(allowed);
      if (!allowed) return;

      const item = (
        a: { id: string; bountyId: string; bountyTitle: string | null },
        personId: string | null
      ): AlertItem => {
        const person = personId ? people.get(personId) : undefined;
        return {
          id: a.id,
          bountyId: a.bountyId,
          bountyTitle: a.bountyTitle,
          name: person?.name ?? null,
          avatar: person?.avatar ?? null,
        };
      };
      // Someone opened while their name was loading is no longer news.
      const unseen = applied.filter(a => !getSeenApplications().has(a.id));
      setQueue(prev => {
        let next: ApplicationAlert[] = prev;
        if (unseen.length > 0) {
          next = enqueueAlert(next, {
            kind: 'applications',
            items: unseen.map(a => item(a, a.hunterId)),
          });
        }
        for (const a of chosen) {
          next = enqueueAlert(next, { kind: 'chosen', items: [item(a, a.posterId)] });
        }
        return next;
      });
    } catch {
      // Offline or a failed read. What is on screen stays; reconnecting also checks.
      if (!current() || retry.left <= 0) return;
      retry.left -= 1;
      retry.timer = setTimeout(() => void check(), RETRY_MS);
    }
  }, []);

  useEffect(() => {
    seqRef.current += 1;
    clearAlertState();
    setPending([]);
    setSeen(new Set());
    setQueue([]);
    setApplicationBannerReady(false);
    const retry = retryRef.current;
    retry.left = MAX_RETRIES;
    if (!userId) return;
    let active = true;
    void check();
    inAppAlertsAllowed()
      .then(allowed => {
        if (active) setApplicationBannerReady(allowed);
      })
      .catch(() => {});
    return () => {
      active = false;
      setApplicationBannerReady(false);
      if (retry.timer) clearTimeout(retry.timer);
      retry.timer = null;
    };
  }, [userId, check]);

  useRealtimeRefresh({
    topic: `application-alerts:${userId}`,
    enabled: !!userId,
    watch: [
      { table: 'bounty_requests', filter: `poster_id=eq.${userId}` },
      { table: 'bounty_requests', filter: `hunter_id=eq.${userId}` },
    ],
    onChange: () => void check(),
  });

  // useRealtimeRefresh only re-reads after 30 s away. Anything that arrived in
  // a shorter absence was held back above, so check on every return.
  useEffect(() => {
    const sub = AppState.addEventListener('change', next => {
      if (next === 'active') void check();
    });
    return () => sub?.remove?.();
  }, [check]);

  useEffect(() => onApplicationCheckRequested(() => void check()), [check]);
  useEffect(
    () => subscribeToSeenApplications(() => setSeen(new Set(getSeenApplications()))),
    []
  );

  const fresh = useMemo(() => newApplications(pending, seen), [pending, seen]);
  const newIds = useMemo(() => new Set(fresh.map(a => a.id)), [fresh]);

  useEffect(() => {
    setQueue(prev => pruneAlerts(prev, newIds));
  }, [newIds]);

  // Looking at an application also reads its entry in the notification center.
  // One at a time through a ref: marking one changes `notifications`, and a
  // write that failed must not be sent again on every render.
  const readSentRef = useRef(new Set<string>());
  useEffect(() => {
    const stale = notifications
      .filter(n => {
        const requestId = n.data?.requestId ?? n.data?.request_id;
        return (
          n.type === 'application' &&
          !n.read &&
          (n.count ?? 1) <= 1 &&
          !!requestId &&
          seen.has(String(requestId)) &&
          !readSentRef.current.has(n.id)
        );
      })
      .map(n => n.id);
    if (stale.length === 0) return;
    stale.forEach(id => readSentRef.current.add(id));
    void markAsRead(stale);
  }, [notifications, seen, markAsRead]);

  const dismissAlert = useCallback(() => setQueue(prev => prev.slice(1)), []);
  const alert = queue[0] ?? null;

  const value = useMemo<ApplicationAlertsValue>(
    () => ({
      newCount: fresh.length,
      newIds,
      applicantsByBounty: countByBounty(pending),
      newByBounty: countByBounty(fresh),
      alert,
      dismissAlert,
    }),
    [fresh, newIds, pending, alert, dismissAlert]
  );

  return (
    <ApplicationAlertsContext.Provider value={value}>{children}</ApplicationAlertsContext.Provider>
  );
}
