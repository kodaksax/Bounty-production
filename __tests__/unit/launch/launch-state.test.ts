import { reportsOwnLaunchReadiness } from '../../../components/launch/launch-route-reporter';
import {
  getLaunchReadyReason,
  hasLaunchScreenFinished,
  markLaunchReady,
  markLaunchScreenFinished,
  resetLaunchStateForTests,
  subscribeLaunchState,
} from '../../../lib/launch/launch-state';

jest.mock('expo-router', () => ({ usePathname: () => '/' }));
jest.mock('../../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ isLoading: false }) }));

beforeEach(() => resetLaunchStateForTests());

describe('launch state', () => {
  it('the first ready report wins and notifies once', () => {
    const listener = jest.fn();
    subscribeLaunchState(listener);
    markLaunchReady('home');
    markLaunchReady('error');
    expect(getLaunchReadyReason()).toBe('home');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('finishing is one-way and notifies', () => {
    const listener = jest.fn();
    subscribeLaunchState(listener);
    expect(hasLaunchScreenFinished()).toBe(false);
    markLaunchScreenFinished();
    markLaunchScreenFinished();
    expect(hasLaunchScreenFinished()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a throwing listener cannot break the launch path', () => {
    const after = jest.fn();
    subscribeLaunchState(() => {
      throw new Error('boom');
    });
    subscribeLaunchState(after);
    expect(() => markLaunchReady('route')).not.toThrow();
    expect(after).toHaveBeenCalled();
  });

  it('unsubscribes', () => {
    const listener = jest.fn();
    const off = subscribeLaunchState(listener);
    off();
    markLaunchReady('home');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('which routes report their own readiness', () => {
  it.each([
    ['/', true],
    ['/tabs', true],
    ['/tabs/bounty-app', true],
    ['/bounty/123', false],
    ['/tabs/bounty-thread/9', false],
    ['/onboarding/welcome', false],
    ['/auth/callback', false],
  ])('%s → %s', (path, own) => {
    expect(reportsOwnLaunchReadiness(path)).toBe(own);
  });
});
