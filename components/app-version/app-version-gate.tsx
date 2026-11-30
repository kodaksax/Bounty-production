/**
 * Mandatory-update gate. Wraps the entire app tree in app/_layout.tsx, ABOVE
 * the router's <Stack>, the auth provider and every deep-link handler.
 *
 * While the gate is not `allowed`, its children are not mounted at all, so no
 * route can render: not via normal navigation, a deep or universal link, a
 * Branch link, an auth callback, or a notification tap. A route-level
 * redirect (like auth/environment-error) would leave those entry points open.
 *
 * - checking: a splash-colored view for at most the controller's
 *   startupWaitMs (the native splash is normally still up).
 * - blocked:  UpdateRequiredScreen.
 * - allowed:  children, untouched.
 *
 * On web and in Expo Go there is no controller and children render directly.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Linking, StyleSheet, View, type AppStateStatus } from 'react-native';
import {
  APP_VERSION_EVENTS,
  getAppVersionGateController,
  openStoreListing,
  type AppVersionGateController,
  type GateState,
} from '../../lib/app-version';
import { hideNativeSplashSafely } from '../../app/auth/splash';
import { UpdateRequiredScreen, updateHelpMailto } from './update-required-screen';

// app.json expo-splash-screen backgroundColor, so a slow check looks like the splash.
const SPLASH_BACKGROUND = '#15803d';

export interface AppVersionGateProps {
  children: React.ReactNode;
  /** Injected in tests; defaults to the process-wide controller. */
  controller?: AppVersionGateController | null;
  /** Injected in tests; defaults to Linking.openURL. */
  openURL?: (url: string) => Promise<unknown>;
}

export function AppVersionGate({ children, controller: injected, openURL }: AppVersionGateProps) {
  const [controller] = useState(() =>
    injected !== undefined ? injected : getAppVersionGateController()
  );
  const [state, setState] = useState<GateState | null>(() => controller?.getState() ?? null);

  useEffect(() => {
    if (!controller) return undefined;
    const unsubscribe = controller.subscribe(setState);
    // Pick up anything that changed between render and subscribe.
    setState(controller.getState());
    void controller.start();

    let previous: AppStateStatus = AppState.currentState;
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active' && previous !== 'active') void controller.onResume();
      previous = next;
    });
    return () => {
      unsubscribe();
      subscription?.remove?.();
    };
  }, [controller]);

  // The root layout hides the native splash after initial navigation, which
  // never happens while blocked (the router isn't mounted), so it would sit
  // out its full timeout. Reveal the update screen as soon as it's decided.
  const blocked = state?.status === 'blocked';
  useEffect(() => {
    if (blocked) void hideNativeSplashSafely();
  }, [blocked]);

  const handleUpdatePress = useCallback(async () => {
    if (!controller) return false;
    const { platform } = controller.installed;
    controller.track(APP_VERSION_EVENTS.APP_UPDATE_BUTTON_CLICKED);
    const result = await openStoreListing(platform, openURL);
    controller.track(APP_VERSION_EVENTS.APP_UPDATE_STORE_OPENED, {
      opened: result.opened,
      url_kind: result.target?.kind ?? null,
      attempts: result.attempts,
    });
    return result.opened;
  }, [controller, openURL]);

  const handleHelpPress = useCallback(() => {
    if (!controller) return;
    const { platform, version } = controller.installed;
    const open = openURL ?? ((url: string) => Linking.openURL(url));
    // No mail app: the address is in the link's own text.
    void Promise.resolve()
      .then(() => open(updateHelpMailto(platform, version)))
      .catch(() => {});
  }, [controller, openURL]);

  if (!controller || !state) return <>{children}</>;

  if (state.status === 'checking') {
    return <View style={styles.checking} testID="app-version-gate-checking" />;
  }

  if (state.status === 'blocked') {
    return (
      <UpdateRequiredScreen
        platform={controller.installed.platform}
        decision={state.decision}
        onUpdatePress={handleUpdatePress}
        onHelpPress={handleHelpPress}
      />
    );
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  checking: { flex: 1, backgroundColor: SPLASH_BACKGROUND },
});
