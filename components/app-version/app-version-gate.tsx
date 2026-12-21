/**
 * Mandatory-update gate. Wraps the entire app tree in app/_layout.tsx, ABOVE
 * the router's <Stack>, the auth provider and every deep-link handler.
 *
 * While the gate is not `allowed`, its children are not mounted at all, so no
 * route can render: not via normal navigation, a deep or universal link, a
 * Branch link, an auth callback, or a notification tap. A route-level
 * redirect (like auth/environment-error) would leave those entry points open.
 *
 * - checking: a launch-colored view for at most the controller's
 *   startupWaitMs (the launch screen normally covers it).
 * - blocked:  UpdateRequiredScreen.
 * - allowed:  children, untouched.
 *
 * Where the gate doesn't apply (getGateExemption: web, Expo Go, development,
 * staging and beta builds) there is no controller and children render directly.
 * Only there can a test of the update screen run (gate-simulation.ts).
 */

import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, Linking, StyleSheet, View, type AppStateStatus } from 'react-native';
import {
  APP_VERSION_EVENTS,
  endGateSimulation,
  getAppVersionGateController,
  getGateSimulation,
  lowerSimulatedMinimum,
  openStoreListing,
  subscribeToGateSimulation,
  type AppVersionGateController,
} from '../../lib/app-version';
import { hideNativeSplashSafely } from '../../app/auth/splash';
import { currentLaunchScheme, LAUNCH_PALETTE } from '../../lib/launch/launch-palette';
import { markLaunchReady } from '../../lib/launch/launch-state';
import { UpdateRequiredScreen, updateHelpMailto } from './update-required-screen';

const noop = () => {};

const TEST_CONTROLS = {
  onLowerMinimum: () => void lowerSimulatedMinimum(),
  onEnd: endGateSimulation,
};

export interface AppVersionGateProps {
  children: React.ReactNode;
  /** Injected in tests; defaults to the process-wide controller. */
  controller?: AppVersionGateController | null;
  /** Injected in tests; defaults to Linking.openURL. */
  openURL?: (url: string) => Promise<unknown>;
}

export function AppVersionGate({ children, controller: injected, openURL }: AppVersionGateProps) {
  const [realController] = useState(() =>
    injected !== undefined ? injected : getAppVersionGateController()
  );
  const simulation = useSyncExternalStore(
    subscribeToGateSimulation,
    getGateSimulation,
    getGateSimulation
  );
  // The real controller always wins, so a test can never stand in for it.
  const controller = realController ?? simulation?.controller ?? null;
  const simulated = !realController && !!simulation;

  const subscribe = useCallback(
    (onChange: () => void) => controller?.subscribe(onChange) ?? noop,
    [controller]
  );
  const getState = useCallback(() => controller?.getState() ?? null, [controller]);
  const state = useSyncExternalStore(subscribe, getState, getState);

  useEffect(() => {
    if (!controller) return undefined;
    void controller.start();

    let previous: AppStateStatus = AppState.currentState;
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active' && previous !== 'active') void controller.onResume();
      previous = next;
    });
    return () => subscription?.remove?.();
  }, [controller]);

  // No route mounts while blocked, so nothing else would ever lift the
  // launch screen. Reveal the update screen as soon as it's decided.
  const blocked = state?.status === 'blocked';
  useEffect(() => {
    if (!blocked) return;
    void hideNativeSplashSafely();
    markLaunchReady('update_required');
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
    // Launch colours, so a slow check reads as the launch screen (which
    // normally covers it anyway).
    const background = LAUNCH_PALETTE[currentLaunchScheme()].background;
    return (
      <View style={[styles.checking, { backgroundColor: background }]} testID="app-version-gate-checking" />
    );
  }

  if (state.status === 'blocked') {
    return (
      <UpdateRequiredScreen
        platform={controller.installed.platform}
        decision={state.decision}
        onUpdatePress={handleUpdatePress}
        onHelpPress={handleHelpPress}
        testControls={simulated ? TEST_CONTROLS : undefined}
      />
    );
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  checking: { flex: 1 },
});
