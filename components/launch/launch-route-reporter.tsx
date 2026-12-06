/**
 * Tells the launch screen when a destination other than the root gate or the
 * tab shell is on screen: a cold-start deep link (/bounty/…, /auth/callback),
 * onboarding, or an auth screen the gate routed to. Those screens own their
 * own loading states, so they count as "up" once auth has restored.
 *
 * The root gate ("/") and the tab shell report for themselves, because both
 * hold a loader of their own before their real content:
 *   "/"                → app/index.tsx (sign-in form / connection interrupted;
 *                        anything else navigates away and lands here again)
 *   "/tabs/bounty-app" → app/tabs/bounty-app.tsx once its checks finish
 *
 * Mounted inside AuthProvider, inside the router.
 */
import { usePathname } from 'expo-router';
import { useEffect } from 'react';
import { useAuthContext } from '../../hooks/use-auth-context';
import { markLaunchReady } from '../../lib/launch/launch-state';

export function reportsOwnLaunchReadiness(pathname: string): boolean {
  return pathname === '/' || pathname === '/tabs' || pathname.startsWith('/tabs/bounty-app');
}

export function LaunchRouteReporter() {
  const pathname = usePathname();
  const { isLoading } = useAuthContext();

  useEffect(() => {
    if (isLoading || !pathname) return;
    if (reportsOwnLaunchReadiness(pathname)) return;
    markLaunchReady('route');
  }, [pathname, isLoading]);

  return null;
}

export default LaunchRouteReporter;
