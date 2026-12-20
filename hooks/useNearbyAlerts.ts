import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Platform } from 'react-native';
import { authProfileService } from '../lib/services/auth-profile-service';
import { getMyCoordinates } from '../lib/services/bounty-location-service';
import { hunterServiceAreaService } from '../lib/services/hunter-service-area-service';
import { notificationService } from '../lib/services/notification-service';
import { useForegroundRefresh } from './useForegroundRefresh';

/**
 * Whether this person will hear about a new job near them.
 *
 * The server tells everyone it can place within range of the job
 * (fn_dispatch_bounty_targeting): by their saved point, their ZIP or a work
 * area. On a phone the news is a push, so that has to be allowed too.
 *
 * - on: they will
 * - needs_area: the server has no idea where they are
 * - needs_push: never asked on this phone
 * - push_blocked: turned off, and only the phone's settings can turn it on
 * - null: not known (checking, or a read failed), or they turned these alerts
 *   off in Bounty's own settings, so nothing is promised
 */
export type NearbyAlerts = 'on' | 'needs_area' | 'needs_push' | 'push_blocked' | null;

async function hasArea(userId: string): Promise<boolean | null> {
  if (authProfileService.getCurrentProfile()?.zip_code?.trim()) return true;
  const point = await getMyCoordinates(userId);
  if (point.ok && point.coords) return true;
  const areas = await hunterServiceAreaService.getAll({ throwOnError: true });
  if (areas.length > 0) return true;
  return point.ok ? false : null;
}

export async function readNearbyAlerts(userId: string): Promise<NearbyAlerts> {
  try {
    const area = await hasArea(userId);
    if (area === null) return null;
    if (!area) return 'needs_area';
    // No push on the web: the news waits in the bell there.
    if (Platform.OS === 'web') return 'on';
    const [push, choices] = await Promise.all([
      notificationService.getPermissionStatus(),
      notificationService.getChannelPreferences(),
    ]);
    // The same choice the server checks before it sends one (absent = on).
    if (choices['marketplace:push'] === false) return null;
    return push === 'granted' ? 'on' : push === 'denied' ? 'push_blocked' : 'needs_push';
  } catch {
    return null;
  }
}

export function useNearbyAlerts(userId: string | null | undefined) {
  const [alerts, setAlerts] = useState<NearbyAlerts>(null);
  const readRef = useRef(0);

  const check = useCallback(async () => {
    const read = ++readRef.current;
    const next = userId ? await readNearbyAlerts(userId) : null;
    if (readRef.current === read) setAlerts(next);
  }, [userId]);

  useEffect(() => {
    void check();
    return () => {
      readRef.current++;
    };
  }, [check]);
  // Back from the phone's settings, where they may have turned it on.
  useForegroundRefresh(() => void check(), { minBackgroundMs: 0 });

  /** The phone's own question, or its settings when it won't ask again. */
  const turnOn = useCallback(async () => {
    if (alerts === 'push_blocked') {
      await Linking.openSettings();
      return;
    }
    await notificationService.requestPermissionsAndRegisterToken();
    await check();
  }, [alerts, check]);

  return { alerts, check, turnOn };
}
