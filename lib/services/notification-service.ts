import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { API_BASE_URL } from 'lib/config/api';
import { ERROR_LOG_THROTTLE } from 'lib/config/network';
import { DEFERRED_PUSH_REGISTRATION_KEY } from 'lib/constants';
import { LOG_KEYS, shouldLog } from 'lib/utils/log-throttle';
import { capture as posthogCapture } from 'lib/posthog';
import { Platform } from 'react-native';
import { inAppBannerCovers } from '../applications/application-alert-store';
import { isForOpenChat } from '../messaging/open-chats';
import { supabase } from '../supabase';
import type { Notification } from '../types';
import { safeCleanup } from '../utils/lifecycle';
// Lazily require expo-notifications to avoid importing native modules at module init
let Notifications: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  Notifications = require('expo-notifications');
} catch {
  Notifications = null;
}

const NOTIFICATION_CACHE_KEY = 'notifications:cache';
const LAST_FETCH_KEY = 'notifications:last_fetch';
const PERMISSION_STATUS_KEY = 'notifications:permission_status';
const PENDING_PUSH_TOKENS_KEY = 'notifications:pending_tokens';
const REGISTER_TOKEN_BACKOFF_BASE_MS = 1000;
const REGISTER_TOKEN_BACKOFF_MAX_MS = 60_000;
// Safety net on the persisted retry cache. Entries are deduped by token+deviceId,
// so this should never be reached in practice; it bounds the damage if a future
// caller writes the key directly or a legacy oversized array is read back.
const MAX_PENDING_PUSH_TOKENS = 20;

// Cache notifications under a per-user key so one account's cached rows can
// never be read back by a different account on the same device. The bare
// `notifications:cache` key is kept only so clearCache can purge caches that
// older builds wrote device-wide.
function notificationCacheKey(userId: string): string {
  return `${NOTIFICATION_CACHE_KEY}:${userId}`;
}

// Helper to safely read response text without throwing further errors
async function safeReadResponseText(response: Response): Promise<string> {
  try {
    // clone the response so reading here doesn't consume it for callers
    const text = await response.clone().text();
    return text;
  } catch (e) {
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
}

// Try fetching the given path, but if the server responds with a 404 HTML page
// (common when the wrong server is bound to the port), attempt a fallback
// by prefixing the path with `/api` and retrying once. Accepts either relative
// paths (preferred) or absolute URLs without double-prefixing the API base.
async function fetchWithApiFallback(path: string, init?: RequestInit): Promise<Response> {
  const isAbsolute = /^https?:\/\//i.test(path);
  const normalizedPath = isAbsolute
    ? path
    : `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;

  try {
    const res = await fetch(normalizedPath, init);

    // If primary returned 404 with an HTML body like "Cannot GET /..." it's likely
    // the wrong server. In that case, try the /api prefixed path as a fallback.
    if (!isAbsolute && res.status === 404) {
      const text = await safeReadResponseText(res);
      if (typeof text === 'string' && /<html|Cannot GET|Cannot POST/i.test(text)) {
        const fallback = `${API_BASE_URL}/api${path.startsWith('/') ? path : `/${path}`}`;
        try {
          const res2 = await fetch(fallback, init);
          // Return the fallback response regardless of status so callers can handle it
          return res2;
        } catch (e) {
          // If fallback failed, return original response so original error is preserved
          return res;
        }
      }
    }
    return res;
  } catch (e) {
    // network-level failure; rethrow so callers can handle
    throw e;
  }
}

// Configure how notifications should be handled when the app is in the foreground
// Only configure if the native module is available in this runtime.
try {
  if (Notifications && typeof Notifications.setNotificationHandler === 'function') {
    Notifications.setNotificationHandler({
      handleNotification: async (notification: any) => {
        // The app's own banner says this one; a system banner on top would be
        // the same news twice. It still goes to the notification list.
        const data = notification?.request?.content?.data;
        // They are looking at this chat: the message is already in front of them.
        const reading = isForOpenChat(data);
        const quiet = reading || inAppBannerCovers(data);
        return {
          shouldShowAlert: !quiet,
          shouldPlaySound: !quiet,
          shouldSetBadge: true,
          shouldShowBanner: !quiet,
          shouldShowList: !reading,
        };
      },
    });
  }
} catch (_e) {
  // ignore
}

// Reusable no-op subscription for environments where expo-notifications is unavailable
const NOOP_SUBSCRIPTION = { remove: () => {} };

export class NotificationService {
  private static instance: NotificationService;
  private cachedNotifications: Notification[] = [];
  private unreadCount: number = 0;
  private registerTokenFailureCount: number = 0;
  private registerTokenRetryAfterMs: number = 0;

  static getInstance(): NotificationService {
    if (!NotificationService.instance) {
      NotificationService.instance = new NotificationService();
    }
    return NotificationService.instance;
  }

  /** Lazily load expo-notifications if not already loaded */
  private ensureNotificationsModule(): void {
    if (!Notifications) {
      try {
        Notifications = require('expo-notifications');
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Create Bounty's Android notification channels.
   *
   * On Android 8+ every notification is delivered through a channel, and the
   * channel — not the payload — owns importance, sound, vibration and whether
   * the notification can appear as a heads-up banner. A channel that is never
   * created means every notification falls back to expo-notifications' generic
   * default channel, so users cannot mute chat without also muting payouts,
   * and Bounty's payment notifications get no priority treatment.
   *
   * These definitions previously existed only in app/hooks/usePushNotifications.tsx,
   * which is not imported anywhere — so in the shipped app no Bounty-defined
   * channel was ever created. They live here instead because this service is
   * the live push path.
   *
   * Channels are created before the permission prompt on purpose: that is the
   * documented Android pattern, it makes the categories visible in system
   * settings immediately, and `setNotificationChannelAsync` is an idempotent
   * upsert so repeat calls are free.
   *
   * NOTE: categorisation only takes effect for messages whose push payload
   * carries the matching `channelId`. Messages sent without one continue to
   * use the default channel below.
   */
  async ensureAndroidChannels(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      this.ensureNotificationsModule();
      if (!Notifications || typeof Notifications.setNotificationChannelAsync !== 'function') {
        return;
      }

      const importance = Notifications.AndroidImportance;
      const vibrationPattern = [0, 250, 250, 250];
      const lightColor = '#008E2A';

      await Promise.all([
        Notifications.setNotificationChannelAsync('messages', {
          name: 'Messages',
          description: 'Chat message notifications',
          importance: importance.HIGH,
          vibrationPattern,
          lightColor,
        }),
        Notifications.setNotificationChannelAsync('bounties', {
          name: 'Bounties',
          description: 'Bounty applications, acceptances and updates',
          importance: importance.HIGH,
          vibrationPattern,
          lightColor,
        }),
        Notifications.setNotificationChannelAsync('payments', {
          name: 'Payments',
          description: 'Payment and payout notifications',
          importance: importance.MAX,
          vibrationPattern,
          lightColor,
        }),
        Notifications.setNotificationChannelAsync('system', {
          name: 'System',
          description: 'System and account notifications',
          importance: importance.DEFAULT,
        }),
        Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: importance.MAX,
          vibrationPattern,
          lightColor,
        }),
      ]);
    } catch (e) {
      // Channel setup is best-effort — never let it break notification setup.
      if (__DEV__) {
        console.warn('[NotificationService] Android channel setup failed:', e);
      }
    }
  }

  /**
   * Validate and normalize permission status to known values
   */
  private normalizePermissionStatus(status: string | null): 'granted' | 'denied' | 'undetermined' {
    const validStatuses = ['granted', 'denied', 'undetermined'] as const;
    if (status && validStatuses.includes(status as (typeof validStatuses)[number])) {
      return status as (typeof validStatuses)[number];
    }
    // Map unexpected values (like 'restricted' on iOS) to 'undetermined'
    return 'undetermined';
  }

  /**
   * Get the current notification permission status without requesting
   */
  async getPermissionStatus(): Promise<'granted' | 'denied' | 'undetermined'> {
    try {
      this.ensureNotificationsModule();
      const { status } = Notifications
        ? await Notifications.getPermissionsAsync()
        : { status: 'undetermined' };
      // Store the status for offline access
      await AsyncStorage.setItem(PERMISSION_STATUS_KEY, status);
      return this.normalizePermissionStatus(status);
    } catch (error) {
      console.error('Error getting permission status:', error);
      // Try to get cached status
      try {
        const cached = await AsyncStorage.getItem(PERMISSION_STATUS_KEY);
        return this.normalizePermissionStatus(cached);
      } catch {
        return 'undetermined';
      }
    }
  }

  /**
   * Get stored permission status from cache (async but faster than checking system permissions)
   */
  async getStoredPermissionStatus(): Promise<'granted' | 'denied' | 'undetermined' | null> {
    try {
      const status = await AsyncStorage.getItem(PERMISSION_STATUS_KEY);
      if (status === null) return null;
      return this.normalizePermissionStatus(status);
    } catch {
      return null;
    }
  }

  /**
   * Request notification permissions and register for push notifications.
   *
   * Pass `prompt: false` from AppState listeners. On Android a permission
   * request starts a system activity even when it auto-denies, which pauses
   * and resumes the app; prompting on resume then loops every ~100ms.
   */
  async requestPermissionsAndRegisterToken({
    prompt = true,
  }: { prompt?: boolean } = {}): Promise<string | null> {
    try {
      this.ensureNotificationsModule();

      // Channels must exist before the first notification is delivered, and
      // creating them ahead of the permission prompt is the documented Android
      // pattern. Awaited (not fire-and-forget) so a token issued moments later
      // can never beat the channels into existence.
      await this.ensureAndroidChannels();

      const { status: existingStatus } = Notifications
        ? await Notifications.getPermissionsAsync()
        : { status: 'undetermined' };
      let finalStatus = existingStatus;

      if (existingStatus !== 'granted' && prompt) {
        const { status } = Notifications
          ? await Notifications.requestPermissionsAsync()
          : { status: 'undetermined' };
        finalStatus = status;
      }

      // Only capture on a genuine transition (undetermined->granted/denied,
      // denied->granted, etc.) -- this function re-runs on every foreground
      // transition, and re-checking an already-settled status isn't a new
      // event worth counting.
      const previousStatus = await AsyncStorage.getItem(PERMISSION_STATUS_KEY);
      if (previousStatus !== finalStatus) {
        posthogCapture('notification_permission_result', {
          status: finalStatus,
          previous_status: previousStatus,
          platform: Platform.OS,
        });
      }

      // Store the permission status
      await AsyncStorage.setItem(PERMISSION_STATUS_KEY, finalStatus);

      if (finalStatus !== 'granted') {
        return null;
      }

      // Get the Expo push token (projectId is required for Expo SDK 48+)
      const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
      const token = Notifications
        ? (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)).data
        : null;

      // Register token with backend
      await this.registerPushToken(token);

      // Also try to flush any tokens we cached from previous failed attempts
      try {
        await this.flushPendingPushTokens();
      } catch {}

      return token;
    } catch (error) {
      console.error('Error requesting notification permissions:', error);
      return null;
    }
  }

  /**
   * Register push token with the backend
   */
  async registerPushToken(token: string, deviceId?: string): Promise<void> {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        try {
          const pendingStr = await AsyncStorage.getItem(PENDING_PUSH_TOKENS_KEY);
          let parsed: { token: string; deviceId?: string }[] = [];
          if (pendingStr) {
            try {
              const candidate = JSON.parse(pendingStr);
              parsed = this.parsePendingPushTokens(candidate);
            } catch {
              parsed = [];
            }
          }
          parsed.push({ token, deviceId });
          await AsyncStorage.setItem(PENDING_PUSH_TOKENS_KEY, JSON.stringify(parsed));
          await AsyncStorage.setItem(DEFERRED_PUSH_REGISTRATION_KEY, 'true');
        } catch (e) {
          if (__DEV__) {
            console.warn(
              '[NotificationService] Failed to persist deferred push token registration',
              e
            );
          }
        }
        if (__DEV__) {
          console.log('[NotificationService] No active session - deferred push token registration');
        }
        return;
      }

      const userId = session.user?.id;

      if (userId && this.shouldSkipRegisterEndpoint()) {
        if (await this.savePushTokenViaSupabase(userId, token, deviceId)) {
          if (__DEV__) {
            console.log('[NotificationService] Skipped register-token endpoint during backoff');
          }
          return;
        }
      }

      const url = `${API_BASE_URL}/notifications/register-token`;
      const response = await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ token, deviceId }),
        // Let network stack handle timeouts naturally
      });

      if (!response.ok) {
        const text = await safeReadResponseText(response);

        // Log different levels based on status code
        if (response.status === 404) {
          // User profile doesn't exist yet - retained for backward compatibility with older backend versions
          // With the current backend fix, this should not occur as profiles are auto-created
          this.noteRegisterEndpointFailure(response.status);
          if (__DEV__) {
            console.log(
              `[NotificationService] User profile not yet created. Backend will create it on next attempt.`
            );
          }
        } else if (response.status === 409) {
          // Conflict - token already registered, which is fine
          if (__DEV__) {
            console.log(
              `[NotificationService] Push token already registered (${response.status}).`
            );
          }
          this.noteRegisterEndpointSuccess();
          return; // Don't throw for 409, it means the token is already registered
        } else if (response.status >= 500) {
          this.noteRegisterEndpointFailure(response.status);
          console.error(
            `Failed to register push token. URL=${url} status=${response.status} body=${text}`
          );
        } else {
          console.warn(
            `Failed to register push token. URL=${url} status=${response.status} body=${text}`
          );
        }

        throw new Error(`Failed to register push token (${response.status})`);
      } else {
        this.noteRegisterEndpointSuccess();
        if (__DEV__) {
          console.log('[NotificationService] Successfully registered push token with backend');
        }
      }
    } catch (error) {
      // Only log actual errors (not expected failures like missing profile)
      // Prefer structured status information on the error object over parsing strings
      let statusCode: number | undefined;

      const anyError = error as any;
      if (anyError && typeof anyError.statusCode === 'number') {
        statusCode = anyError.statusCode;
      } else if (anyError && typeof anyError.status === 'number') {
        statusCode = anyError.status;
      } else if (anyError && anyError.response && typeof anyError.response.status === 'number') {
        statusCode = anyError.response.status;
      } else if (anyError instanceof Error) {
        // Fallback to parsing status code from error message if no structured property exists
        const statusMatch = anyError.message.match(/\((\d{3})\)/);
        if (statusMatch) {
          statusCode = parseInt(statusMatch[1], 10);
        }
      }

      const isExpectedError = statusCode === 404 || statusCode === 409;

      if (!isExpectedError) {
        console.error('Error registering push token:', error);
      }

      if (statusCode === undefined || statusCode === 404 || statusCode >= 500) {
        this.noteRegisterEndpointFailure(statusCode);
      }

      // Fallback: save the token directly via Supabase. In production builds the
      // app talks to Supabase Edge Functions, where no `/notifications/register-token`
      // route exists, so the REST call above 404s and this is the only path that
      // actually persists the token. Without it the `push_tokens` row is never
      // created and cross-user events (messages, applications, acceptances, status
      // changes) processed by the `process-notification` edge function find no
      // token to push to.
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const userId = session?.user?.id;
        if (userId && (await this.savePushTokenViaSupabase(userId, token, deviceId))) {
          if (__DEV__) {
            console.log(
              '[NotificationService] Successfully registered push token via Supabase fallback'
            );
          }
          return;
        }
      } catch {}
      // As a last resort, cache and retry later so the user isn't blocked
      try {
        const pendingStr = await AsyncStorage.getItem(PENDING_PUSH_TOKENS_KEY);
        let pending: { token: string; deviceId?: string }[] = [];
        if (pendingStr) {
          try {
            const candidate = JSON.parse(pendingStr);
            pending = this.parsePendingPushTokens(candidate);
          } catch {
            pending = [];
          }
        }
        // Dedupe on token+deviceId. Without this, every failed attempt appended
        // another copy of the *same* token to a cache that persists across
        // restarts, and the next successful flush then replayed one redundant
        // registration call per accumulated copy.
        const isDuplicate = pending.some(p => p.token === token && p.deviceId === deviceId);
        if (!isDuplicate) {
          pending.push({ token, deviceId });
        }
        await AsyncStorage.setItem(
          PENDING_PUSH_TOKENS_KEY,
          JSON.stringify(pending.slice(-MAX_PENDING_PUSH_TOKENS))
        );
        if (__DEV__) {
          console.log('[NotificationService] Cached push token for later registration');
        }
      } catch {}
    }
  }

  /**
   * Determine whether a PostgREST/Supabase error was caused by referencing a
   * column that does not exist in the current schema. Used to transparently
   * fall back between the canonical `profile_id` owner column and the legacy
   * `user_id` column on the `push_tokens` table.
   */
  private isMissingColumnError(error: any, column: string): boolean {
    if (!error) return false;
    const code = String(error.code ?? '');
    const message = String(error.message ?? '').toLowerCase();
    const col = column.toLowerCase();
    return (
      code === '42703' ||
      code === 'PGRST204' ||
      (message.includes('column') && message.includes(col) && message.includes('does not exist'))
    );
  }

  /**
   * Persist a push token directly via Supabase.
   *
   * The canonical `push_tokens` schema uses `profile_id` as the owner column,
   * but some older environments use `user_id`. Try the canonical column first
   * and transparently fall back to the legacy one when the column is missing.
   * Upsert on the unique `token` column so re-registering an existing token
   * refreshes ownership and re-enables it (a token previously disabled by
   * delivery failures would otherwise never receive pushes again).
   *
   * Returns true when the token was persisted, false otherwise so the caller
   * can cache it for a later retry.
   */
  private async savePushTokenViaSupabase(
    userId: string,
    token: string,
    deviceId?: string
  ): Promise<boolean> {
    const platform = Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : undefined;
    const ownerColumns: Array<'profile_id' | 'user_id'> = ['profile_id', 'user_id'];
    for (const ownerColumn of ownerColumns) {
      try {
        const row: Record<string, unknown> = {
          [ownerColumn]: userId,
          token,
          enabled: true,
        };
        if (deviceId !== undefined) {
          row.device_id = deviceId;
        }
        if (platform) row.platform = platform;

        const { error } = await supabase.from('push_tokens').upsert(row, { onConflict: 'token' });

        if (!error) return true;
        // If this owner column does not exist in the current schema, try the next candidate.
        if (this.isMissingColumnError(error, ownerColumn)) continue;
        // Any other error (e.g. RLS, network): stop and let the caller cache for retry.
        return false;
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Resolve the signed-in user id, or undefined when there is no session. */
  private async getCurrentUserId(): Promise<string | undefined> {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return session?.user?.id ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Persist the in-memory cache under the given user's key. No-op without a user. */
  private async persistCachedNotifications(userId?: string): Promise<void> {
    const resolvedUserId = userId ?? (await this.getCurrentUserId());
    if (!resolvedUserId) return;
    try {
      await AsyncStorage.setItem(
        notificationCacheKey(resolvedUserId),
        JSON.stringify(this.cachedNotifications)
      );
    } catch (error) {
      console.error('Error persisting notification cache:', error);
    }
  }

  async fetchNotifications(
    limit: number = 50,
    offset: number = 0,
    /**
     * Reject when the server couldn't be read and nothing is saved on this
     * phone, instead of resolving `[]`: "you're all caught up" has to be true.
     */
    options: { throwOnError?: boolean } = {}
  ): Promise<Notification[]> {
    let userId: string | undefined;
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return [];
      }

      // First try Supabase directly (more reliable for development)
      userId = session.user?.id;
      if (userId) {
        try {
          const { data, error: sbErr } = await supabase
            .from('notifications')
            .select('*')
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

          if (!sbErr && data) {
            this.cachedNotifications = data as any;
            await this.persistCachedNotifications(userId);
            await AsyncStorage.setItem(LAST_FETCH_KEY, new Date().toISOString());
            return this.cachedNotifications;
          }
        } catch (supabaseError) {
          // If Supabase fails, try API as fallback
          if (__DEV__) {
            console.log('[NotificationService] Supabase query failed, trying API fallback');
          }
        }
      }

      // Fallback to API endpoint
      const url = `${API_BASE_URL}/notifications?limit=${limit}&offset=${offset}`;
      const response = await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
        // Let network stack handle timeouts naturally
      });

      if (!response.ok) {
        // Don't spam console with errors in development when backend is unreachable
        if (__DEV__) {
          if (shouldLog(LOG_KEYS.NOTIF_FETCH_ERROR, ERROR_LOG_THROTTLE.MODERATE)) {
            console.log('[NotificationService] API unreachable, using cached notifications');
          }
        } else {
          const text = await safeReadResponseText(response);
          console.error(
            `Failed to fetch notifications. URL=${url} status=${response.status} body=${text}`
          );
        }
        // Return cached notifications instead of throwing
        const saved = await this.getCachedNotifications(userId);
        if (options.throwOnError && saved.length === 0) {
          throw Object.assign(new Error('Notifications request failed'), { status: response.status });
        }
        return saved;
      }

      const data = await response.json();
      this.cachedNotifications = data.notifications || [];

      // Cache notifications locally
      await this.persistCachedNotifications(userId);
      await AsyncStorage.setItem(LAST_FETCH_KEY, new Date().toISOString());

      return this.cachedNotifications;
    } catch (error) {
      // Silent failure in development when backend is unreachable
      if (__DEV__) {
        if (shouldLog(LOG_KEYS.NOTIF_FETCH_ERROR, ERROR_LOG_THROTTLE.MODERATE)) {
          console.log('[NotificationService] Backend unreachable - using cached notifications');
        }
      } else {
        console.error('Error fetching notifications:', error);
      }
      // Return cached notifications on error
      const saved = await this.getCachedNotifications(userId);
      if (options.throwOnError && saved.length === 0) throw error;
      return saved;
    }
  }

  /**
   * Get cached notifications from AsyncStorage for the given user (defaults to
   * the signed-in user). Scoped by user id so a fetch error can't hand one
   * account the previous account's cached notifications.
   */
  async getCachedNotifications(userId?: string): Promise<Notification[]> {
    try {
      const resolvedUserId = userId ?? (await this.getCurrentUserId());
      if (!resolvedUserId) return [];
      const cached = await AsyncStorage.getItem(notificationCacheKey(resolvedUserId));
      if (cached) {
        this.cachedNotifications = JSON.parse(cached);
        return this.cachedNotifications;
      }
      return [];
    } catch (error) {
      console.error('Error getting cached notifications:', error);
      return [];
    }
  }

  /**
   * How many notifications are unread, counting what the list shows: an
   * archived row is out of the list, so it can't be opened to clear it.
   */
  async getUnreadCount(): Promise<number> {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return 0;
      }

      // First try Supabase directly (more reliable for development)
      const userId = session.user?.id;
      if (userId) {
        try {
          const { count, error: sbErr } = await supabase
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('read', false)
            .eq('archived', false);

          if (!sbErr && typeof count === 'number') {
            this.unreadCount = count;
            return this.unreadCount;
          }
        } catch (supabaseError) {
          // If Supabase fails, try API as fallback
          if (__DEV__) {
            console.log('[NotificationService] Supabase query failed, trying API fallback');
          }
        }
      }

      // Fallback to API endpoint
      const url = `${API_BASE_URL}/notifications/unread-count`;
      const response = await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
        // Let network stack handle timeouts naturally
      });

      if (!response.ok) {
        // Don't spam console with errors in development when backend is unreachable
        if (__DEV__) {
          if (shouldLog(LOG_KEYS.NOTIF_UNREAD_ERROR, ERROR_LOG_THROTTLE.MODERATE)) {
            console.log('[NotificationService] API unreachable, using cached count');
          }
        } else {
          const text = await safeReadResponseText(response);
          console.error(
            `Failed to fetch unread count. URL=${url} status=${response.status} body=${text}`
          );
        }
        return this.unreadCount; // Return cached value instead of throwing
      }

      const data = await response.json();
      this.unreadCount = data.count || 0;
      return this.unreadCount;
    } catch (error) {
      // Silent failure in development when backend is unreachable
      if (__DEV__) {
        if (shouldLog(LOG_KEYS.NOTIF_UNREAD_ERROR, ERROR_LOG_THROTTLE.MODERATE)) {
          console.log('[NotificationService] Backend unreachable - using cached unread count');
        }
      } else {
        console.error('Error fetching unread count:', error);
      }
      return this.unreadCount; // Return cached value
    }
  }

  /**
   * Mark notification(s) as read. Rejects when it couldn't be saved, so
   * callers don't lower the unread badge for a change the server never made
   * and the offline queue keeps the action to retry.
   *
   * Supabase-first like markAsUnread: the `/notifications/mark-read` route
   * exists only on the Node API, not on the notifications edge function, so
   * where API_BASE_URL points at the functions it answered 404 and every
   * single mark-read was silently lost.
   */
  async markAsRead(notificationIds: string[]): Promise<void> {
    if (notificationIds.length === 0) return;
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (!session?.access_token || !userId) {
      throw new Error('Not signed in');
    }

    const applyLocally = async () => {
      this.cachedNotifications = this.cachedNotifications.map(notif =>
        notificationIds.includes(notif.id) ? { ...notif, read: true } : notif
      );
      await this.persistCachedNotifications(userId);
      this.syncBadgeCount().catch(() => {});
    };

    try {
      const { error } = await supabase
        .from('notifications')
        .update({ read: true })
        .in('id', notificationIds)
        .eq('user_id', userId);
      if (!error) {
        await applyLocally();
        return;
      }
      if (__DEV__) {
        console.log('[NotificationService] mark-read update failed, falling back to API:', error);
      }
    } catch (error) {
      if (__DEV__) {
        console.log('[NotificationService] mark-read update threw, falling back to API:', error);
      }
    }

    try {
      const url = `${API_BASE_URL}/notifications/mark-read`;
      const response = await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ notificationIds }),
      });

      if (!response.ok) {
        const text = await safeReadResponseText(response);
        console.error(
          `Failed to mark notifications as read. URL=${url} status=${response.status} body=${text}`
        );
        throw new Error('Failed to mark notifications as read');
      }

      await applyLocally();
    } catch (error) {
      console.error('Error marking notifications as read:', error);
      throw error;
    }
  }

  /**
   * Mark all of the signed-in user's unread notifications as read in one
   * batch call. Used both by the explicit "Mark all read" button and by the
   * Notification Center's on-open/on-focus auto-mark-read behavior (see
   * components/notifications/notification-center-screen.tsx), so this must
   * stay a single atomic operation rather than a per-row loop.
   */
  async markAllAsRead(): Promise<void> {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return;
      }

      // Prefer the atomic server-side RPC (supabase/migrations/
      // 20260908010000_mark_all_notifications_read_rpc.sql) -- a single
      // `UPDATE ... WHERE user_id = auth.uid() AND read = false` -- over the
      // Node API route below, matching the Supabase-first pattern already
      // used by fetchNotifications/getUnreadCount in this service.
      const { error: rpcError } = await supabase.rpc('mark_all_notifications_read');
      if (!rpcError) {
        this.cachedNotifications = this.cachedNotifications.map(notif => ({ ...notif, read: true }));
        await this.persistCachedNotifications(session.user?.id);
        this.unreadCount = 0;
        this.syncBadgeCount().catch(() => {});
        return;
      }
      if (__DEV__) {
        console.log(
          '[NotificationService] mark_all_notifications_read RPC failed, falling back to API:',
          rpcError
        );
      }

      const url = `${API_BASE_URL}/notifications/mark-all-read`;
      const response = await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
        // Let network stack handle timeouts naturally
      });

      if (!response.ok) {
        const text = await safeReadResponseText(response);
        console.error(
          `Failed to mark all notifications as read. URL=${url} status=${response.status} body=${text}`
        );
        throw new Error('Failed to mark all notifications as read');
      }

      // Update local cache
      this.cachedNotifications = this.cachedNotifications.map(notif => ({ ...notif, read: true }));
      await this.persistCachedNotifications(session.user?.id);
      this.unreadCount = 0;

      // Sync OS badge to 0
      this.syncBadgeCount().catch(() => {});
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      // Best-effort Supabase fallback (final safety net if both the RPC and
      // the Node API route are unavailable)
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const userId = session?.user?.id;
        if (userId) {
          await supabase
            .from('notifications')
            .update({ read: true })
            .eq('user_id', userId)
            .eq('read', false);
          this.cachedNotifications = this.cachedNotifications.map(n => ({ ...n, read: true }));
          await this.persistCachedNotifications(userId);
          this.unreadCount = 0;
        }
      } catch {}
    }
  }

  /**
   * Mark notification(s) as unread. Supabase-direct (no Node API route exists
   * for this — it's a new operation added for the Notification Center), matching
   * the "Supabase-first" resilience style used elsewhere in this service.
   */
  async markAsUnread(notificationIds: string[]): Promise<void> {
    try {
      const { error } = await supabase
        .from('notifications')
        .update({ read: false })
        .in('id', notificationIds);
      if (error) throw error;

      this.cachedNotifications = this.cachedNotifications.map(notif =>
        notificationIds.includes(notif.id) ? { ...notif, read: false } : notif
      );
      await this.persistCachedNotifications();
      this.syncBadgeCount().catch(() => {});
    } catch (error) {
      console.error('Error marking notifications as unread:', error);
      throw error;
    }
  }

  /**
   * Archive/unarchive notification(s) — removes them from the default
   * Notification Center view without deleting the row.
   */
  async archiveNotifications(notificationIds: string[], archived: boolean = true): Promise<void> {
    try {
      const { error } = await supabase
        .from('notifications')
        .update({ archived })
        .in('id', notificationIds);
      if (error) throw error;

      this.cachedNotifications = this.cachedNotifications.map(notif =>
        notificationIds.includes(notif.id) ? { ...notif, archived } : notif
      );
      await this.persistCachedNotifications();
    } catch (error) {
      console.error('Error archiving notifications:', error);
      throw error;
    }
  }

  /**
   * Fetch notifications filtered by category, excluding archived rows by
   * default. Used by the Notification Center's category filter chips.
   * Supabase-direct only (new query shape, no legacy Node route to fall back to).
   */
  async fetchNotificationsByCategory(
    category: import('../types').NotificationCategory | 'all',
    options: { includeArchived?: boolean; limit?: number; offset?: number } = {}
  ): Promise<Notification[]> {
    const { includeArchived = false, limit = 50, offset = 0 } = options;
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) return [];

      let query = supabase
        .from('notifications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (category !== 'all') query = query.eq('category', category);
      if (!includeArchived) query = query.eq('archived', false);

      const { data, error } = await query;
      if (error) throw error;
      return (data as any) || [];
    } catch (error) {
      console.error('Error fetching notifications by category:', error);
      return [];
    }
  }

  /**
   * Fetch all notification_channel_preferences rows for the signed-in user,
   * keyed as `${category}:${channel}` -> enabled. Absent keys mean "allow"
   * (row-absent = allow default, matching process-notification's server-side
   * behavior) — callers should treat a missing key as `true`.
   */
  async getChannelPreferences(): Promise<Record<string, boolean>> {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) return {};

      const { data, error } = await supabase
        .from('notification_channel_preferences')
        .select('category, channel, enabled')
        .eq('user_id', userId);
      if (error) throw error;

      const map: Record<string, boolean> = {};
      for (const row of (data as any[]) || []) {
        map[`${row.category}:${row.channel}`] = row.enabled;
      }
      return map;
    } catch (error) {
      console.error('Error fetching notification channel preferences:', error);
      return {};
    }
  }

  /**
   * Upsert a single category x channel preference toggle.
   */
  async setChannelPreference(
    category: import('../types').NotificationCategory,
    channel: 'push' | 'email' | 'sms' | 'in_app',
    enabled: boolean
  ): Promise<void> {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (!userId) return;

    const { error } = await supabase
      .from('notification_channel_preferences')
      .upsert(
        { user_id: userId, category, channel, enabled },
        { onConflict: 'user_id,category,channel' }
      );
    if (error) {
      console.error('Error saving notification channel preference:', error);
      throw error;
    }
  }

  /**
   * Setup notification listeners
   */
  setupNotificationListeners(
    onNotificationReceived?: (notification: any) => void,
    onNotificationTapped?: (response: any) => void
  ) {
    this.ensureNotificationsModule();

    // If still unavailable (web or simulator), return a no-op subscription
    if (!Notifications || typeof Notifications.addNotificationReceivedListener !== 'function') {
      return {
        receivedSubscription: NOOP_SUBSCRIPTION,
        responseSubscription: NOOP_SUBSCRIPTION,
        remove: () => {},
      };
    }

    // Listener for notifications received while app is in foreground
    const receivedSubscription = Notifications.addNotificationReceivedListener(
      (notification: any) => {
        if (onNotificationReceived) {
          onNotificationReceived(notification);
        }
        // Refresh notifications and sync badge count
        this.fetchNotifications();
        this.syncBadgeCount();
      }
    );

    // Listener for when user taps on a notification
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(
      (response: any) => {
        if (onNotificationTapped) {
          onNotificationTapped(response);
        }
      }
    );

    return {
      receivedSubscription,
      responseSubscription,
      remove: () => {
        safeCleanup(receivedSubscription);
        safeCleanup(responseSubscription);
      },
    };
  }

  /**
   * Reads the unread count and puts the same number on the app icon, so the
   * two can't disagree. Returns the count.
   */
  async syncBadgeCount(): Promise<number> {
    const count = await this.getUnreadCount();
    try {
      this.ensureNotificationsModule();
      if (Notifications && typeof Notifications.setBadgeCountAsync === 'function') {
        await Notifications.setBadgeCountAsync(count);
      }
    } catch {
      // Non-fatal: the app icon is best-effort
    }
    return count;
  }

  /**
   * Clear all cached notifications for the given user (defaults to the
   * signed-in user). Resets the in-memory copies and removes the AsyncStorage
   * entries. Call on logout so the next account on this device can't read the
   * previous account's notifications.
   */
  async clearCache(userId?: string): Promise<void> {
    try {
      const resolvedUserId = userId ?? (await this.getCurrentUserId());
      if (resolvedUserId) {
        await AsyncStorage.removeItem(notificationCacheKey(resolvedUserId));
      }
      // Also remove the legacy device-wide key so a cache written by an older
      // build can't survive logout.
      await AsyncStorage.removeItem(NOTIFICATION_CACHE_KEY);
      await AsyncStorage.removeItem(LAST_FETCH_KEY);
      this.cachedNotifications = [];
      this.unreadCount = 0;
      // Also clear the OS badge
      this.syncBadgeCount().catch(() => {});
    } catch (error) {
      console.error('Error clearing notification cache:', error);
    }
  }

  /**
   * Deregister the current push token from the backend.
   * Call on logout to prevent notifications from being delivered to a device
   * after the user signs out (token scoping per user).
   */
  async deregisterPushToken(): Promise<void> {
    try {
      this.ensureNotificationsModule();
      // Only proceed if we can retrieve the token
      if (!Notifications) return;

      const permStatus = await this.getStoredPermissionStatus();
      if (permStatus !== 'granted') return;

      let token: string | null = null;
      try {
        const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
        token = (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined))
          .data;
      } catch {
        return;
      }
      if (!token) return;

      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      const url = `${API_BASE_URL}/notifications/token`;
      try {
        await fetchWithApiFallback(url.replace(API_BASE_URL, ''), {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ token }),
        });
      } catch {
        // Best-effort: also try Supabase fallback. `token` is globally unique, so
        // deleting by token alone is sufficient and avoids the owner-column
        // (`profile_id` vs `user_id`) schema mismatch. RLS still restricts the
        // delete to the user's own row.
        try {
          await supabase.from('push_tokens').delete().eq('token', token);
        } catch {}
      }

      // Clear any locally cached pending tokens for this device
      try {
        await AsyncStorage.removeItem(PENDING_PUSH_TOKENS_KEY);
      } catch {}
    } catch (error) {
      // Non-fatal: log and continue logout
      console.warn('[NotificationService] deregisterPushToken failed (non-fatal):', error);
    }
  }

  /**
   * Flush any push tokens cached due to earlier network failures.
   */
  private async flushPendingPushTokens() {
    try {
      const str = await AsyncStorage.getItem(PENDING_PUSH_TOKENS_KEY);
      if (!str) return;
      let pending: { token: string; deviceId?: string }[] = [];
      try {
        const candidate = JSON.parse(str);
        if (!Array.isArray(candidate)) {
          await AsyncStorage.removeItem(PENDING_PUSH_TOKENS_KEY);
          return;
        }
        pending = this.parsePendingPushTokens(candidate);
      } catch {
        await AsyncStorage.removeItem(PENDING_PUSH_TOKENS_KEY);
        return;
      }
      await AsyncStorage.removeItem(PENDING_PUSH_TOKENS_KEY);
      // Collapse duplicates before replaying. Existing installs may already hold
      // a cache bloated by the pre-dedupe append path, and registering the same
      // token N times is N-1 wasted round trips.
      const seen = new Set<string>();
      const unique = pending.filter(p => {
        const key = `${p.token}|${p.deviceId ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      for (const p of unique.slice(-MAX_PENDING_PUSH_TOKENS)) {
        try {
          await this.registerPushToken(p.token, p.deviceId);
        } catch {}
      }
    } catch {}
  }

  /**
   * Parse and validate cached pending push token entries from AsyncStorage.
   * Keeps only records with a non-empty token and an optional string deviceId.
   */
  private parsePendingPushTokens(value: unknown): { token: string; deviceId?: string }[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is { token: string; deviceId?: string } => {
      if (!item || typeof item !== 'object') return false;
      const tokenValue = (item as any).token;
      const deviceIdValue = (item as any).deviceId;
      return (
        typeof tokenValue === 'string' &&
        tokenValue.length > 0 &&
        (deviceIdValue === undefined || typeof deviceIdValue === 'string')
      );
    });
  }

  private shouldSkipRegisterEndpoint(now: number = Date.now()): boolean {
    return this.registerTokenRetryAfterMs > now;
  }

  private noteRegisterEndpointSuccess(): void {
    this.registerTokenFailureCount = 0;
    this.registerTokenRetryAfterMs = 0;
  }

  private noteRegisterEndpointFailure(_statusCode?: number): void {
    this.registerTokenFailureCount += 1;
    const exponent = Math.max(0, this.registerTokenFailureCount - 1);
    const backoffMs = Math.min(
      REGISTER_TOKEN_BACKOFF_BASE_MS * 2 ** exponent,
      REGISTER_TOKEN_BACKOFF_MAX_MS
    );
    this.registerTokenRetryAfterMs = Date.now() + backoffMs;
  }

  /**
   * Send cancellation request notification
   */
  async sendCancellationRequestNotification(
    recipientId: string,
    bountyId: string,
    bountyTitle: string,
    requesterType: 'poster' | 'hunter'
  ): Promise<boolean> {
    try {
      const notification: Omit<Notification, 'id'> = {
        user_id: recipientId,
        type: 'cancellation_request',
        title: 'Cancellation Request',
        body: `The ${requesterType} has requested to cancel the bounty "${bountyTitle}"`,
        data: {
          bountyId,
        },
        read: false,
        created_at: new Date().toISOString(),
      };

      // Insert notification directly into Supabase
      const { error } = await supabase.from('notifications').insert(notification);

      if (error) {
        console.error('Error creating cancellation request notification:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Error sending cancellation request notification:', error);
      return false;
    }
  }

  /**
   * Send cancellation accepted notification
   */
  async sendCancellationAcceptedNotification(
    recipientId: string,
    bountyId: string,
    bountyTitle: string,
    refundAmount: number
  ): Promise<boolean> {
    try {
      const notification: Omit<Notification, 'id'> = {
        user_id: recipientId,
        type: 'cancellation_accepted',
        title: 'Cancellation Accepted',
        body: `Your cancellation request for "${bountyTitle}" has been accepted. Refund: $${refundAmount.toFixed(2)}`,
        data: {
          bountyId,
          amount: refundAmount,
        },
        read: false,
        created_at: new Date().toISOString(),
      };

      // Insert notification directly into Supabase
      const { error } = await supabase.from('notifications').insert(notification);

      if (error) {
        console.error('Error creating cancellation accepted notification:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Error sending cancellation accepted notification:', error);
      return false;
    }
  }

  /**
   * Send cancellation rejected notification
   */
  async sendCancellationRejectedNotification(
    recipientId: string,
    bountyId: string,
    bountyTitle: string,
    reason: string
  ): Promise<boolean> {
    try {
      const notification: Omit<Notification, 'id'> = {
        user_id: recipientId,
        type: 'cancellation_rejected',
        title: 'Cancellation Rejected',
        body: `Your cancellation request for "${bountyTitle}" has been rejected. Reason: ${reason}`,
        data: {
          bountyId,
        },
        read: false,
        created_at: new Date().toISOString(),
      };

      // Insert notification directly into Supabase
      const { error } = await supabase.from('notifications').insert(notification);

      if (error) {
        console.error('Error creating cancellation rejected notification:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Error sending cancellation rejected notification:', error);
      return false;
    }
  }
}

export const notificationService = NotificationService.getInstance();
