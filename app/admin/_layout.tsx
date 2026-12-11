// app/admin/_layout.tsx - Layout for admin route group with gating
//
// Admin lives under a real `/admin` URL segment, not an `(admin)` route group.
// Groups add no URL segment, so `(admin)/bounty/[id]` and `bounty/[id]` both
// answered `/bounty/:id` and expo-router resolved every bounty notification
// tap (`/bounty/:id?source=notification`) to the admin detail screen —
// admins saw the console, everyone else was redirected to the feed
// (GitHub #809, #812). __tests__/unit/route-url-collisions.test.ts guards this.
//
// The admin group used to paint itself `#1B1E24` (a legacy dark green) while
// AdminHeader had already moved to the canonical dark surface, so every admin
// screen rendered a navy header on a green body. Both now come from the app
// theme, which also means the console follows light mode like the rest of the
// product instead of being permanently dark green.

import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';
import { Redirect, Stack, useRouter, useSegments } from 'expo-router';
import React from 'react';
import { AdminMfaRequired } from '../../components/admin/AdminMfaRequired';
import { ScreenLoader } from '../../components/ui/screen-loader';
import { useAppTheme } from '../../hooks/use-app-theme';
import { useAdmin } from '../../lib/admin-context';
import { useAdminMfaPreflight } from '../../lib/admin/admin-mfa-preflight';
import { MFA_CHALLENGE_ROUTE } from '../../lib/auth/mfa-gate';
import { ROUTES } from '../../lib/routes';
import { withReplayMask } from '../../components/replay-mask';

function AdminLayout() {
  const { isAdmin, isLoading } = useAdmin();
  const { theme } = useAppTheme();
  const pathname = usePathname();

  // Match the safe-area background to the themed screen background.
  useScreenBackground(theme.background);
  const router = useRouter();
  const segments = useSegments() as string[];
  // Ask the server once whether admin tools need an MFA step-up (SEC-05). Only
  // when the server flag is on does it answer yes; any failure to ask is
  // treated as "no" because the server enforces regardless.
  const mfa = useAdminMfaPreflight(isAdmin && !isLoading);
  // The security screen is where an admin without an authenticator sets one
  // up, so it must stay reachable while the rest of the console is closed.
  const onSecurityScreen = segments.slice(-2).join('/') === 'settings/security';

  // Show loading while checking admin status
  if (isLoading) {
    return <ScreenLoader label="Checking permissions…" />;
  }

  // Redirect if not admin.
  //
  // This is a UX guard only: it keeps a non-admin from landing on a screen
  // that would fail every query anyway. It is NOT the authorization boundary.
  // Every admin read goes through RLS or the service-role Edge Functions
  // (admin-profiles / admin-withdrawals / admin-review-id), each of which
  // re-verifies `app_metadata.role === 'admin'` on the JWT server-side, so
  // removing this redirect would not grant anyone data access.
  if (!isAdmin) {
    return <Redirect href="/tabs/bounty-app" />;
  }

  // Render admin screens if authorized. AdminSheetProvider owns the one
  // confirm / choice sheet and the in-page notice banner every admin screen
  // uses instead of React Native's Alert, which does nothing on web (FIN-10) and drops
  // buttons past the third on Android (UX-04).
  if (mfa.status === 'checking') {
    return <ScreenLoader label="Checking permissions…" />;
  }

  if (mfa.status === 'mfa_required' && !onSecurityScreen) {
    return (
      <AdminMfaRequired
        hasVerifiedFactor={mfa.hasVerifiedFactor}
        onEnterCode={() => router.replace(MFA_CHALLENGE_ROUTE as any)}
        onSetUp={() => router.push(ROUTES.ADMIN.SETTINGS.SECURITY as any)}
        onCheckAgain={mfa.recheck}
        onLeave={() => router.replace('/tabs/bounty-app')}
      />
    );
  }

  // Render admin screens if authorized
  return (
    <AdminSheetProvider routeKey={pathname}>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: theme.background },
          animation: 'slide_from_right',
        }}
      />
    </AdminSheetProvider>
  );
}

export default withReplayMask(AdminLayout);
