/**
 * Resolves when the cold start has somewhere to be: the auth gate navigated,
 * or the first real screen reported in (lib/launch/launch-state.ts), or
 * `maxWaitMs` passed. Used only to time the "app interactive" mark.
 *
 * Navigation alone isn't enough: a signed-out returning user stays on "/" and
 * sees the sign-in form without any navigation, so their startup was always
 * recorded as the full wait longer than it really was (#1185).
 */
import {
  isInitialNavigationDone,
  onInitialNavigationDone,
} from '../../app/initial-navigation/initialNavigation';
import { getLaunchReadyReason, subscribeLaunchState } from './launch-state';

export function whenFirstScreenSettled(maxWaitMs: number): Promise<void> {
  if (isInitialNavigationDone() || getLaunchReadyReason() !== null) return Promise.resolve();
  return new Promise<void>(resolve => {
    let stopNavigation: (() => void) | undefined;
    let stopLaunch: (() => void) | undefined;
    const finish = () => {
      clearTimeout(timer);
      stopNavigation?.();
      stopLaunch?.();
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    stopNavigation = onInitialNavigationDone(finish);
    stopLaunch = subscribeLaunchState(() => {
      if (getLaunchReadyReason() !== null) finish();
    });
  });
}
