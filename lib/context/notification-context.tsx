// Lazily require expo-notifications to avoid native import at module evaluation time
import { useRouter } from 'expo-router';
import {
    createContext,
    ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { markAnnounced, requestApplicationCheck } from '../applications/application-alert-store';
import { capture as posthogCapture } from '../posthog';
import { categoryForNotificationType } from '../config/notification-taxonomy';
import { getNotificationBountyId, resolveNotificationDeepLink } from '../services/notification-deep-links';
import { openDeepLink } from '../navigation/deferred-deep-link';
import { notificationService } from '../services/notification-service';
import { isNotificationsChannelConnected, subscribeToNotifications } from '../services/notification-realtime';
import { supabase } from '../supabase';
import type { Notification } from '../types';
import { safeCleanup } from '../utils/lifecycle';
import {
    resolveSupabaseAuthSubscription,
    safeUnsubscribe,
    SupabaseAuthSubscription,
} from '../utils/supabase-subscription';
let Notifications: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  Notifications = require('expo-notifications');
} catch {
  Notifications = null;
}

// Delay before navigating to ensure router is ready (milliseconds)
const ROUTER_READY_DELAY_MS = 100;

/** How many of the newest notifications the list loads. */
const PAGE_SIZE = 50;

interface NotificationContextType {
  notifications: Notification[];
  unreadCount: number;
  loading: boolean;
  /** The last read failed and there was nothing saved to show instead. */
  loadError: unknown;
  fetchNotifications: () => Promise<void>;
  markAsRead: (notificationIds: string[]) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  refreshUnreadCount: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

export function NotificationProvider({ children }: { children: ReactNode }) {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const router = useRouter();
  const isMountedRef = useRef(true);
  // Tracks the signed-in user id so the realtime subscription below can
  // rebuild itself when the user changes (sign-out/sign-in without a full
  // app remount, e.g. on a shared device) instead of staying subscribed
  // to — or filtered on — the previous user.
  const [userId, setUserId] = useState<string | null>(null);
  // Whether the notifications realtime channel is currently SUBSCRIBED, so
  // the polling fallback below can skip redundant network calls once
  // realtime is actually delivering events.
  const realtimeConnectedRef = useRef(false);

  // The bell and the app icon show the same number. Reading a chat clears its
  // notices in the database (useMarkChatRead), and this is how both find out.
  const refreshUnreadCount = useCallback(async () => {
    try {
      const count = await notificationService.syncBadgeCount();
      // Skip the state update (and the re-render fan-out to every consumer)
      // when the poll returns the same count as last time.
      if (isMountedRef.current) setUnreadCount(prev => (prev === count ? prev : count));
    } catch {
      // Silent failure - getUnreadCount already handles logging appropriately
      // Don't spam console with additional error messages
    }
  }, []);

  const fetchNotifications = useCallback(async () => {
    try {
      setLoading(true);
      const fetchedNotifications = await notificationService.fetchNotifications(PAGE_SIZE, 0, {
        throwOnError: true,
      });
      if (!isMountedRef.current) return;
      setLoadError(null);
      setNotifications(fetchedNotifications);

      // A full page is not all of them: only the server has that number.
      if (fetchedNotifications.length < PAGE_SIZE) {
        setUnreadCount(fetchedNotifications.filter(n => !n.read && !n.archived).length);
      } else {
        void refreshUnreadCount();
      }
    } catch (error) {
      console.error('Error fetching notifications:', error);
      if (isMountedRef.current) setLoadError(error);
    } finally {
      if (isMountedRef.current) setLoading(false);
    }
  }, [refreshUnreadCount]);

  const markAsRead = useCallback(async (notificationIds: string[]) => {
    try {
      await notificationService.markAsRead(notificationIds);

      // Update local state
      if (!isMountedRef.current) return;
      setNotifications(prev =>
        prev.map(notif => (notificationIds.includes(notif.id) ? { ...notif, read: true } : notif))
      );

      // Update unread count
      setUnreadCount(prev => Math.max(0, prev - notificationIds.length));
    } catch (error) {
      console.error('Error marking notifications as read:', error);
    }
  }, []);

  const markAllAsRead = useCallback(async () => {
    try {
      await notificationService.markAllAsRead();

      if (!isMountedRef.current) return;
      // Update local state
      setNotifications(prev => prev.map(notif => ({ ...notif, read: true })));
      setUnreadCount(0);
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
    }
  }, []);

  // Handle notification tap navigation. Delegates to the shared deep-link
  // registry (lib/services/notification-deep-links.ts) so cold-start and
  // warm-tap paths — and the Notification Center's own tap handling — all
  // resolve destinations identically instead of duplicating this logic.
  const handleNotificationTap = useCallback(
    async (response: any, surface: 'push_tap' | 'cold_start' = 'push_tap') => {
      const data = response.notification.request.content.data || {};
      const type = data.type || 'update';
      const action = resolveNotificationDeepLink({ type, data });
      // They are on their way to it; a banner would say it again.
      if ((type === 'application' || type === 'acceptance') && data.requestId) {
        markAnnounced([String(data.requestId)]);
      }

      // `surface` distinguishes a live tap (foreground/background) from the
      // app being launched by a notification, matching the `surface` values
      // used at the other notification_opened call sites (notification
      // center row tap, action-sheet "View") so downstream funnel analysis
      // has one consistent schema across every source.
      posthogCapture('notification_opened', {
        notification_type: type,
        category: categoryForNotificationType(type),
        bounty_id: getNotificationBountyId(data),
        deep_link_kind: action.kind,
        surface,
      });

      // On a cold start the root gate is still deciding where the launch
      // lands; openDeepLink holds the destination until it has, so the gate's
      // own navigation can't replace it (lib/navigation/deferred-deep-link.ts).
      const push = (path: string) => router.push(path as any);
      if (action.kind === 'route') {
        openDeepLink(action.path, push);
      } else if (action.kind === 'conversation') {
        openDeepLink(`/tabs/messenger/${encodeURIComponent(action.conversationId)}`, push);
      } else if (data.senderId) {
        // Legacy fallback for payloads that predate the `type` field.
        openDeepLink(`/profile/${data.senderId}`, push);
      }
    },
    [router]
  );

  // Track whether initial notification has been handled to prevent duplicate navigation
  const initialNotificationHandled = useRef(false);

  // Check for notification that launched the app
  const checkInitialNotification = useCallback(async () => {
    // Prevent duplicate handling. Claimed before the await below: setting it
    // only once a response arrived let two overlapping checks (the effect
    // re-running while the first read was in flight) both route the same tap.
    if (initialNotificationHandled.current) return;
    initialNotificationHandled.current = true;

    try {
      if (!Notifications) {
        // try to require at runtime if not already loaded
        try {
          Notifications = require('expo-notifications');
        } catch {
          /* ignore */
        }
      }
      const response = Notifications
        ? await Notifications.getLastNotificationResponseAsync()
        : null;
      if (response) {
        // Clear it once taken: the ref above dies with this JS context, so
        // without this an OTA reload (or any remount) would read the same
        // response again and send the person back to an old destination.
        try {
          Notifications?.clearLastNotificationResponse?.();
        } catch {
          /* best effort; older native builds lack it */
        }
        // Small delay to ensure router is ready
        setTimeout(() => {
          if (isMountedRef.current) {
            handleNotificationTap(response, 'cold_start');
          }
        }, ROUTER_READY_DELAY_MS);
      }
    } catch (error) {
      console.error('Error checking initial notification:', error);
    }
  }, [handleNotificationTap]);

  // Re-attempt token registration whenever the app comes to the foreground.
  // This covers two cases that the mount-time call misses:
  //   1. Session wasn't ready at mount → registerPushToken skipped silently
  //   2. User enabled notifications in Settings after denying at first prompt
  // It only checks permission and never prompts: see requestPermissionsAndRegisterToken.
  useEffect(() => {
    let lastAppState = AppState.currentState;

    const handleAppStateChange = (nextState: AppStateStatus) => {
      if (lastAppState !== 'active' && nextState === 'active') {
        notificationService
          .requestPermissionsAndRegisterToken({ prompt: false })
          .then(token => {
            if (__DEV__) {
              console.log(
                '[NotificationContext] foreground re-registration result:',
                token ?? 'no token (permissions denied or session missing)'
              );
            }
          })
          .catch(error => {
            if (__DEV__) {
              console.warn('[NotificationContext] foreground re-registration failed:', error);
            }
          });
      }
      lastAppState = nextState;
    };

    const sub = AppState.addEventListener('change', handleAppStateChange);
    return () => safeCleanup(sub);
  }, []);

  // Setup notification listeners and register an already-granted token on mount
  useEffect(() => {
    // Never prompt here. This provider mounts at the app root on every launch,
    // including a fresh install sitting on the signed-out landing page, and on
    // iOS the system prompt can only be shown once. Signing in and finishing
    // onboarding ask; this only registers a token when permission exists.
    notificationService
      .requestPermissionsAndRegisterToken({ prompt: false })
      .then(token => {
        if (__DEV__) {
          console.log(
            '[NotificationContext] mount registration result:',
            token ?? 'no token (permissions denied or session missing)'
          );
        }
      })
      .catch(error => {
        if (__DEV__) {
          console.warn('[NotificationContext] mount registration failed:', error);
        }
      });

    // Check if app was opened from a notification
    checkInitialNotification();

    // Ensure Notifications is available when setting up listeners
    if (!Notifications) {
      try {
        Notifications = require('expo-notifications');
      } catch {
        /* ignore */
      }
    }

    // Setup listeners
    const listeners = notificationService.setupNotificationListeners(
      // On notification received (foreground)
      (notification: any) => {
        const data = notification?.request?.content?.data || {};
        const type = data.type || 'update';
        posthogCapture('notification_received', {
          notification_type: type,
          category: categoryForNotificationType(type),
          bounty_id: data.bountyId ?? null,
          app_state: 'foreground',
        });
        // Refresh notifications list
        fetchNotifications();
        refreshUnreadCount();
        // The system banner is held back for these (notification-service), so
        // make sure the in-app one runs even if Realtime is down.
        if (type === 'application' || type === 'acceptance') requestApplicationCheck();
      },
      // On notification tapped
      handleNotificationTap
    );

    // Initial fetch
    fetchNotifications();

    return () => {
      safeCleanup(listeners);
    };
  }, [fetchNotifications, refreshUnreadCount, handleNotificationTap, checkInitialNotification]);

  // Track the signed-in user id so the realtime subscription effect below
  // can rebuild when it changes.
  useEffect(() => {
    let cancelled = false;
    let cleanupRequested = false;
    let authSubscription: SupabaseAuthSubscription | undefined;

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!cancelled) setUserId(session?.user?.id ?? null);
    });

    const ret = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        setUserId(null);
      } else if (session?.user?.id) {
        setUserId(session.user.id);
      }
    });

    resolveSupabaseAuthSubscription(
      ret,
      resolvedSubscription => {
        authSubscription = resolvedSubscription;
        if (cleanupRequested) {
          safeUnsubscribe(authSubscription);
        }
      },
      error => {
        console.error('[NotificationContext] Failed to register auth listener:', error);
      }
    );

    return () => {
      cancelled = true;
      cleanupRequested = true;
      safeUnsubscribe(authSubscription);
    };
  }, []);

  // React to the signed-in user changing while the app stays foregrounded
  // (e.g. sign out then sign back in as a different account without
  // backgrounding). NotificationProvider lives at the app root and never
  // remounts on account switch, so without this the previous account's
  // notifications and badge stay on screen until a realtime insert or a
  // pull-to-refresh forces a fetch.
  useEffect(() => {
    // Drop the previous account's notifications and badge from state right
    // away, including on sign-out (userId → null).
    setNotifications([]);
    setUnreadCount(0);

    if (!userId) return;

    // Refetch for the newly signed-in user and re-register the push token so
    // the device's token isn't left associated with the previous user.
    fetchNotifications();
    notificationService.requestPermissionsAndRegisterToken().catch(error => {
      if (__DEV__) {
        console.warn('[NotificationContext] re-registration on user change failed:', error);
      }
    });
  }, [userId, fetchNotifications]);

  // Realtime subscription to notifications table so unread count and list
  // update immediately when a new notification is inserted for this user.
  // Rebuilds whenever `userId` changes so a sign-out/sign-in without a full
  // app remount doesn't leave the channel filtered on the previous user.
  useEffect(() => {
    realtimeConnectedRef.current = false;
    if (!userId) return;

    // Shared, reference-counted channel (lib/services/notification-realtime.ts)
    // — the bell badge and the Notification Center screen can both subscribe
    // to the same `notifications:${userId}` feed without opening duplicate
    // realtime channels.
    const unsubscribe = subscribeToNotifications(userId, () => {
      try {
        fetchNotifications();
        refreshUnreadCount();
      } catch (e) {
        console.error('notif realtime fetch failed', e);
      }
    });

    // isNotificationsChannelConnected reflects the shared channel's join
    // state; poll it briefly after subscribing so the fallback-poll gate
    // below reacts once the channel actually reaches SUBSCRIBED.
    const checkConnected = () => {
      realtimeConnectedRef.current = isNotificationsChannelConnected(userId);
    };
    checkConnected();
    const connectedCheckInterval = setInterval(checkConnected, 2000);

    return () => {
      realtimeConnectedRef.current = false;
      clearInterval(connectedCheckInterval);
      unsubscribe();
    };
  }, [userId, fetchNotifications, refreshUnreadCount]);

  // Track mounted state to prevent setState after unmount
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Fallback poll for unread count. Now that the realtime channel above is
  // actually wired to a published table, this should rarely fire — it skips
  // the network call entirely whenever the realtime channel is SUBSCRIBED,
  // and pauses while the app is backgrounded. It only does real work when
  // realtime hasn't (yet) connected.
  useEffect(() => {
    const tick = () => {
      if (realtimeConnectedRef.current) return;
      if (AppState.currentState !== 'active') return;
      refreshUnreadCount();
    };

    const interval = setInterval(tick, 30000); // 30 seconds

    // Register interval for test cleanup
    if (process.env.NODE_ENV === 'test') {
      const _i = interval as any;
      if (typeof _i?.unref === 'function') {
        try {
          _i.unref();
        } catch {
          /* ignore */
        }
      }
      (globalThis as any).__BACKGROUND_INTERVALS = (globalThis as any).__BACKGROUND_INTERVALS || [];
      (globalThis as any).__BACKGROUND_INTERVALS.push(interval);
    }

    return () => {
      clearInterval(interval);
    };
  }, [refreshUnreadCount]);

  // Memoized so consumers only re-render when notifications/unreadCount/loading
  // actually change, not on every 30s poll tick when the count is unchanged
  // (refreshUnreadCount above already skips the setState in that case, but
  // memoizing here also protects against re-renders from unrelated state in
  // this provider, e.g. AppState listener churn).
  const value: NotificationContextType = useMemo(
    () => ({
      notifications,
      unreadCount,
      loading,
      loadError,
      fetchNotifications,
      markAsRead,
      markAllAsRead,
      refreshUnreadCount,
    }),
    [
      notifications,
      unreadCount,
      loading,
      loadError,
      fetchNotifications,
      markAsRead,
      markAllAsRead,
      refreshUnreadCount,
    ]
  );

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

export function useNotifications() {
  const context = useContext(NotificationContext);
  if (context === undefined) {
    throw new Error('useNotifications must be used within a NotificationProvider');
  }
  return context;
}
