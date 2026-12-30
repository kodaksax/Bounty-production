/**
 * The update gate mounted with its real controller and storage, per build
 * environment, plus the internal test mode (lib/app-version/gate-simulation.ts).
 */
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(async () => {}) },
}));
jest.mock('../../app/auth/splash', () => ({ hideNativeSplashSafely: jest.fn(async () => {}) }));

const mockBuild = { channel: 'production' as string | null };
jest.mock('expo-updates', () => ({
  get channel() {
    return mockBuild.channel;
  },
}));
jest.mock('expo-application', () => ({ nativeApplicationVersion: '2.2.5', nativeBuildVersion: '2' }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { executionEnvironment: 'standalone' } }));
const mockConfig = { supabase: { url: '', anonKey: 'anon' } };
jest.mock('../../lib/config', () => ({
  config: mockConfig,
  supabaseKeyOnlyHeaders: jest.requireActual('../../lib/config').supabaseKeyOnlyHeaders,
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState, Platform, Text } from 'react-native';
import { AppVersionGate } from '../../components/app-version/app-version-gate';
import {
  __resetAppVersionGateControllerForTests,
  endGateSimulation,
  getGateSimulation,
  isGateSimulationAvailable,
  startGateSimulation,
} from '../../lib/app-version';
import refs from '../../lib/config/supabase-refs.json';
import { analyticsService } from '../../lib/services/analytics-service';

const trackEvent = analyticsService.trackEvent as jest.Mock;
const g = globalThis as { __DEV__?: boolean };
const originalDev = g.__DEV__;
const originalFetch = global.fetch;
const store = new Map<string, string>();
const fetchMock = jest.fn();

const BLOCKS = {
  ios_minimum_version: '2.2.6',
  ios_latest_version: '2.2.6',
  force_update_enabled: true,
};
const respond = (row: unknown) => fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => [row] });
const events = () => trackEvent.mock.calls.map(([name]) => name);

/** A fresh process of a build on `channel`, against that channel's backend. */
function boot(channel: 'production' | 'staging' | 'beta') {
  mockBuild.channel = channel;
  mockConfig.supabase.url = `https://${refs.byChannel[channel]}.supabase.co`;
  __resetAppVersionGateControllerForTests();
}

function mount() {
  return render(
    <AppVersionGate>
      <Text>APP CONTENT</Text>
    </AppVersionGate>
  );
}

async function leaveAndReturn() {
  const calls = (AppState.addEventListener as jest.Mock).mock.calls;
  const listener = calls[calls.length - 1][1] as (s: string) => void;
  await act(async () => {
    listener('background');
    listener('active');
  });
}

beforeEach(() => {
  g.__DEV__ = false;
  (Platform as { OS: string }).OS = 'ios';
  store.clear();
  (AsyncStorage.getItem as jest.Mock).mockImplementation(async (k: string) => store.get(k) ?? null);
  (AsyncStorage.setItem as jest.Mock).mockImplementation(async (k: string, v: string) => void store.set(k, v));
  (AsyncStorage.removeItem as jest.Mock).mockImplementation(async (k: string) => void store.delete(k));
  (AppState.addEventListener as jest.Mock).mockClear();
  trackEvent.mockClear();
  fetchMock.mockReset();
  respond(BLOCKS);
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  act(() => endGateSimulation());
  g.__DEV__ = originalDev;
  global.fetch = originalFetch;
});

const cachedBlock = JSON.stringify({ raw: BLOCKS, fetchedAt: Date.now() - 1000 });
const keyFor = (channel: 'production' | 'staging' | 'beta') =>
  `bounty.appVersionPolicy.v1.${refs.byChannel[channel]}`;

describe('staging and beta', () => {
  it.each(['staging', 'beta'] as const)('%s opens with an enforcing policy and a cached block', async channel => {
    boot(channel);
    store.set(keyFor(channel), cachedBlock);
    const screen = mount();
    expect(screen.getByText('APP CONTENT')).toBeTruthy();
    await act(async () => {});
    expect(screen.getByText('APP CONTENT')).toBeTruthy();
    // Not merely allowed: never asked, so no later answer can block it.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(AppState.addEventListener).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
  });
});

describe('production is unaffected', () => {
  it('blocks a binary below the minimum version', async () => {
    boot('production');
    const screen = mount();
    await waitFor(() => screen.getByTestId('update-required-screen'));
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    expect(screen.queryByTestId('update-gate-test-bar')).toBeNull();
    expect(events()).toContain('app_update_required');
  });

  it('blocks a binary below the minimum build', async () => {
    boot('production');
    respond({ ios_minimum_build: 3, force_update_enabled: true });
    const screen = mount();
    await waitFor(() => screen.getByText(/You have build 2\. Build 3 or newer is required\./));
  });

  it('blocks from the cache alone when offline', async () => {
    boot('production');
    store.set(keyFor('production'), cachedBlock);
    fetchMock.mockRejectedValue(new Error('offline'));
    const screen = mount();
    await waitFor(() => screen.getByTestId('update-required-screen'));
  });

  it('ignores a policy cached by a staging build on the same phone', async () => {
    boot('production');
    store.set(keyFor('staging'), cachedBlock);
    fetchMock.mockRejectedValue(new Error('offline'));
    const screen = mount();
    await waitFor(() => screen.getByText('APP CONTENT'));
  });

  it.each([
    ['malformed policy', () => respond('nonsense')],
    ['network failure', () => fetchMock.mockRejectedValue(new Error('offline'))],
  ])('fails open on a %s', async (_name, arrange) => {
    boot('production');
    arrange();
    const screen = mount();
    await waitFor(() => screen.getByText('APP CONTENT'));
  });

  it('refuses to start a test, and a blocked app stays blocked', async () => {
    boot('production');
    const screen = mount();
    await waitFor(() => screen.getByTestId('update-required-screen'));
    expect(isGateSimulationAvailable()).toBe(false);
    await act(async () => {
      expect(await startGateSimulation('now')).toEqual({ started: false, reason: 'not_available' });
      expect(await startGateSimulation('on_return')).toEqual({ started: false, reason: 'not_available' });
    });
    expect(getGateSimulation()).toBeNull();
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    expect(events()).not.toContain('app_update_gate_test');
  });

  it('a test already running can never replace the real gate', async () => {
    boot('staging');
    await startGateSimulation('on_return'); // its controller says "allowed"
    boot('production');
    const screen = mount();
    await waitFor(() => screen.getByTestId('update-required-screen'));
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    expect(screen.queryByTestId('update-gate-test-bar')).toBeNull();
  });
});

describe('test mode on staging', () => {
  beforeEach(() => boot('staging'));

  it('shows the real update screen, marked as a test, and stays up on return', async () => {
    const screen = mount();
    await act(async () => {
      expect(await startGateSimulation('now')).toEqual({ started: true });
    });
    expect(screen.getByTestId('update-gate-test-bar')).toBeTruthy();
    expect(screen.getByText(/You have version 2\.2\.5\. Version 2\.2\.6 or newer is required\./)).toBeTruthy();
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    await leaveAndReturn();
    expect(screen.getByTestId('update-required-screen')).toBeTruthy();
  });

  it('the update button opens the store', async () => {
    const openURL = jest.fn(async () => true);
    const screen = render(
      <AppVersionGate openURL={openURL}>
        <Text>APP CONTENT</Text>
      </AppVersionGate>
    );
    await act(async () => void (await startGateSimulation('now')));
    await act(async () => void fireEvent.press(screen.getByTestId('update-required-button')));
    expect(openURL).toHaveBeenCalledWith('itms-apps://apps.apple.com/app/id6756679797');
  });

  it.each(['update-gate-test-lower', 'update-gate-test-end'])('%s brings the app back', async testID => {
    const screen = mount();
    await act(async () => void (await startGateSimulation('now')));
    await act(async () => void fireEvent.press(screen.getByTestId(testID)));
    await waitFor(() => screen.getByText('APP CONTENT'));
    expect(getGateSimulation()).toBeNull();
    await act(async () => {});
    expect(screen.getByText('APP CONTENT')).toBeTruthy();
  });

  it('on_return: the running app is untouched until it is reopened', async () => {
    const screen = mount();
    await act(async () => void (await startGateSimulation('on_return')));
    expect(screen.getByText('APP CONTENT')).toBeTruthy();
    await leaveAndReturn();
    await waitFor(() => screen.getByTestId('update-gate-test-bar'));
  });

  it('is recorded separately from real enforcement, and stores nothing', async () => {
    const screen = mount();
    await act(async () => void (await startGateSimulation('now')));
    await act(async () => void fireEvent.press(screen.getByTestId('update-gate-test-lower')));
    expect(new Set(events())).toEqual(new Set(['app_update_gate_test']));
    expect(trackEvent).toHaveBeenCalledWith(
      'app_update_gate_test',
      expect.objectContaining({ action: 'started_now', build_channel: 'staging', exemption: 'internal_channel' })
    );
    expect(store.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
