/**
 * The mandatory-update gate as mounted (components/app-version/*).
 *
 * What this pins down: while the gate is not `allowed`, the app tree it wraps
 * is NOT MOUNTED, so there is nothing for a deep link, auth callback,
 * notification tap or ordinary navigation to reach. The root-layout contract
 * test (app-version-gate-layout.test.ts) pins that the router, auth provider
 * and link handlers are all inside that tree.
 */

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn() },
}));
const mockHideSplash = jest.fn().mockResolvedValue(undefined);
jest.mock('../../app/auth/splash', () => ({
  hideNativeSplashSafely: (...args: unknown[]) => mockHideSplash(...args),
}));

import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState, Text } from 'react-native';
import { AppVersionGate } from '../../components/app-version/app-version-gate';
import { UPDATE_REQUIRED_COPY } from '../../components/app-version/update-required-screen';
import {
  AppVersionGateController,
  type AppVersionEvent,
} from '../../lib/app-version/gate-controller';
import type { InstalledApp } from '../../lib/app-version/policy';

const row = (min: string) => ({
  ios_minimum_version: min,
  ios_latest_version: '2.3.0',
  android_minimum_version: min,
  android_latest_version: '2.3.0',
  force_update_enabled: true,
  update_message: null,
});
const BLOCKS = row('2.3.0');
const ALLOWS = row('2.2.0');

function makeController(opts: { fetch: jest.Mock; installed?: Partial<InstalledApp>; cache?: unknown }) {
  const events: { event: AppVersionEvent; props: Record<string, unknown> }[] = [];
  const controller = new AppVersionGateController({
    installed: { platform: 'ios', version: '2.2.4', build: '131', ...opts.installed },
    fetchPolicy: opts.fetch,
    readCache: async () => (opts.cache !== undefined ? { raw: opts.cache, fetchedAt: Date.now() } : null),
    writeCache: async () => {},
    readLastBlocked: async () => null,
    writeLastBlocked: async () => {},
    track: (event, props) => events.push({ event, props }),
    startupWaitMs: 50,
    resumeRecheckMs: 0,
  });
  return { controller, events };
}

const AppContent = () => <Text>APP CONTENT</Text>;

function captureAppStateListener(): (state: string) => void {
  const calls = (AppState.addEventListener as jest.Mock).mock.calls;
  const [, listener] = calls[calls.length - 1];
  return listener;
}

describe('AppVersionGate', () => {
  beforeEach(() => {
    (AppState.addEventListener as jest.Mock).mockClear();
  });

  it('renders the app untouched where the gate does not apply (web / Expo Go)', () => {
    const { getByText } = render(
      <AppVersionGate controller={null}>
        <AppContent />
      </AppVersionGate>
    );
    expect(getByText('APP CONTENT')).toBeTruthy();
  });

  it('mounts nothing of the app while the first check is running', async () => {
    let resolve!: (v: unknown) => void;
    const fetch = jest.fn(() => new Promise(r => (resolve = r)));
    const { controller } = makeController({ fetch });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    expect(screen.getByTestId('app-version-gate-checking')).toBeTruthy();
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    // The fetch starts after the cache read.
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    await act(async () => resolve(ALLOWS));
    expect(screen.getByText('APP CONTENT')).toBeTruthy();
  });

  it('supported version: the app renders', async () => {
    const { controller } = makeController({ fetch: jest.fn().mockResolvedValue(ALLOWS) });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => expect(screen.getByText('APP CONTENT')).toBeTruthy());
    expect(screen.queryByTestId('update-required-screen')).toBeNull();
  });

  it('unsupported version: the update screen replaces the app, with no way to dismiss it', async () => {
    const { controller } = makeController({ fetch: jest.fn().mockResolvedValue(BLOCKS) });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => expect(screen.getByTestId('update-required-screen')).toBeTruthy());
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    expect(screen.getByText(UPDATE_REQUIRED_COPY.title)).toBeTruthy();
    expect(screen.getByText(UPDATE_REQUIRED_COPY.reassurance)).toBeTruthy();
    expect(screen.getByText(/You have version 2\.2\.4\. Version 2\.3\.0 or newer is required\./)).toBeTruthy();
    // The only button on the screen is "Update Bounty".
    // (Props query: the jest react-native mock's Pressable is a bare host
    // string, which RNTL's role matcher doesn't treat as accessible.)
    const buttons = screen.UNSAFE_queryAllByProps({ accessibilityRole: 'button' });
    expect(buttons).toHaveLength(1);
    expect(buttons[0].props.accessibilityLabel).toBe(UPDATE_REQUIRED_COPY.button);
    // No dismiss affordance anywhere (the body copy's "to continue
    // discovering…" is prose, so match whole labels only).
    expect(
      screen.queryByText(/^\s*(skip|later|not now|remind me later|continue|continue anyway|close|dismiss|cancel)\s*$/i)
    ).toBeNull();
  });

  it('"Can\'t update?" emails support with the version, as a link, not a second button', async () => {
    const { controller } = makeController({ fetch: jest.fn().mockResolvedValue(BLOCKS) });
    const openURL = jest.fn().mockResolvedValue(true);
    const screen = render(
      <AppVersionGate controller={controller} openURL={openURL}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-help'));
    // The address is in the visible text, so it works without a mail app.
    expect(screen.getByText("Can't update? Email support@bountyfinder.app")).toBeTruthy();
    expect(screen.getByTestId('update-required-help').props.accessibilityRole).toBe('link');
    await act(async () => {
      fireEvent.press(screen.getByTestId('update-required-help'));
    });
    expect(openURL).toHaveBeenCalledTimes(1);
    const url = String(openURL.mock.calls[0][0]);
    expect(url.startsWith('mailto:support@bountyfinder.app?subject=')).toBe(true);
    expect(decodeURIComponent(url)).toContain('Bounty version: 2.2.4.');
    // Plain words: no "bounties" / "bounty information" on this screen.
    expect(`${UPDATE_REQUIRED_COPY.body} ${UPDATE_REQUIRED_COPY.reassurance}`).not.toMatch(/bount(y|ies) (information)|bounties/i);
  });

  it('uses the remote update_message when one is set', async () => {
    const { controller } = makeController({
      fetch: jest.fn().mockResolvedValue({ ...BLOCKS, update_message: 'Payments changed. Please update.' }),
    });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => expect(screen.getByText('Payments changed. Please update.')).toBeTruthy());
  });

  it('iOS: "Update Bounty" opens the App Store and is reported', async () => {
    const { controller, events } = makeController({ fetch: jest.fn().mockResolvedValue(BLOCKS) });
    const openURL = jest.fn().mockResolvedValue(true);
    const screen = render(
      <AppVersionGate controller={controller} openURL={openURL}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-button'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('update-required-button'));
    });
    expect(openURL).toHaveBeenCalledWith('itms-apps://apps.apple.com/app/id6756679797');
    const names = events.map(e => e.event);
    expect(names).toContain('app_update_button_clicked');
    expect(events.find(e => e.event === 'app_update_store_opened')?.props).toMatchObject({
      opened: true,
      url_kind: 'native',
      installed_version: '2.2.4',
      minimum_version: '2.3.0',
    });
  });

  it('Android: opens the Play Store listing for app.bountyfinder.BOUNTYExpo', async () => {
    const { controller } = makeController({
      fetch: jest.fn().mockResolvedValue(BLOCKS),
      installed: { platform: 'android' },
    });
    const openURL = jest.fn().mockResolvedValue(true);
    const screen = render(
      <AppVersionGate controller={controller} openURL={openURL}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-button'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('update-required-button'));
    });
    expect(openURL).toHaveBeenCalledWith('market://details?id=app.bountyfinder.BOUNTYExpo');
  });

  it('store cannot open: explains what to do and stays on the gate', async () => {
    const { controller, events } = makeController({ fetch: jest.fn().mockResolvedValue(BLOCKS) });
    const openURL = jest.fn().mockRejectedValue(new Error('cannot open'));
    const screen = render(
      <AppVersionGate controller={controller} openURL={openURL}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-button'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('update-required-button'));
    });
    expect(openURL).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/We couldn.t open the App Store/)).toBeTruthy();
    expect(screen.queryByText('APP CONTENT')).toBeNull();
    expect(events.find(e => e.event === 'app_update_store_opened')?.props).toMatchObject({ opened: false });
  });

  it('returning from the store without updating keeps the gate up', async () => {
    const fetch = jest.fn().mockResolvedValue(BLOCKS);
    const { controller } = makeController({ fetch });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-screen'));
    const onChange = captureAppStateListener();
    await act(async () => {
      onChange('background');
      onChange('active');
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('update-required-screen')).toBeTruthy();
    expect(screen.queryByText('APP CONTENT')).toBeNull();
  });

  it('a lowered policy picked up on resume mounts the app', async () => {
    const fetch = jest.fn().mockResolvedValue(BLOCKS);
    const { controller } = makeController({ fetch });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-screen'));
    fetch.mockResolvedValue(ALLOWS);
    const onChange = captureAppStateListener();
    await act(async () => {
      onChange('background');
      onChange('active');
    });
    await waitFor(() => expect(screen.getByText('APP CONTENT')).toBeTruthy());
  });

  it('a minimum raised while the app is open unmounts the app on resume', async () => {
    const fetch = jest.fn().mockResolvedValue(ALLOWS);
    const { controller } = makeController({ fetch });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByText('APP CONTENT'));
    fetch.mockResolvedValue(BLOCKS);
    const onChange = captureAppStateListener();
    await act(async () => {
      onChange('background');
      onChange('active');
    });
    await waitFor(() => expect(screen.getByTestId('update-required-screen')).toBeTruthy());
    expect(screen.queryByText('APP CONTENT')).toBeNull();
  });

  it('offline with a cached block: gate shows immediately, app never mounts', async () => {
    const fetch = jest.fn().mockRejectedValue({ code: 'network_error' });
    const { controller } = makeController({ fetch, cache: BLOCKS });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-screen'));
    expect(screen.queryByText('APP CONTENT')).toBeNull();
  });

  it('hides the native splash as soon as it blocks (the router never mounts to do it)', async () => {
    mockHideSplash.mockClear();
    const { controller } = makeController({ fetch: jest.fn().mockResolvedValue(BLOCKS) });
    const screen = render(
      <AppVersionGate controller={controller}>
        <AppContent />
      </AppVersionGate>
    );
    await waitFor(() => screen.getByTestId('update-required-screen'));
    expect(mockHideSplash).toHaveBeenCalled();
  });
});
