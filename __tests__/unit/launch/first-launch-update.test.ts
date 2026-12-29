/**
 * The first open of a new install waits for the latest over-the-air update
 * (lib/launch/first-launch-update.ts). What matters: only that open waits, it
 * always ends, and it can neither loop nor restart under someone.
 */
const mockUpdates = {
  isEnabled: true,
  isEmbeddedLaunch: true,
  isEmergencyLaunch: false,
  checkForUpdateAsync: jest.fn(),
  fetchUpdateAsync: jest.fn(),
  reloadAsync: jest.fn(),
};
jest.mock('expo-updates', () => mockUpdates);

const mockApplication = {
  nativeBuildVersion: '200',
  getInstallationTimeAsync: jest.fn(),
};
jest.mock('expo-application', () => mockApplication);

const mockStore = new Map<string, string>();
const mockSetItem = jest.fn();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: async (key: string) => mockStore.get(key) ?? null,
    setItem: (key: string, value: string) => mockSetItem(key, value),
  },
}));

import fs from 'fs';
import path from 'path';
import {
  FIRST_LAUNCH_RELOAD_GRACE_MS,
  FIRST_LAUNCH_UPDATE_MAX_WAIT_MS,
  isFirstLaunchUpdatePending,
  resetFirstLaunchUpdateForTests,
  runFirstLaunchUpdate,
} from '../../../lib/launch/first-launch-update';

const never = () => new Promise<never>(() => {});

/** Starts a launch and reports whether the app has been allowed to open. */
function launch() {
  resetFirstLaunchUpdateForTests();
  const state = { open: false };
  void runFirstLaunchUpdate().then(() => {
    state.open = true;
  });
  return state;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  (global as any).__DEV__ = false;
  mockStore.clear();
  mockSetItem.mockReset().mockImplementation(async (key: string, value: string) => {
    mockStore.set(key, value);
  });
  Object.assign(mockUpdates, { isEnabled: true, isEmbeddedLaunch: true, isEmergencyLaunch: false });
  mockUpdates.checkForUpdateAsync.mockReset().mockResolvedValue({ isAvailable: true });
  mockUpdates.fetchUpdateAsync.mockReset().mockResolvedValue({ isNew: true });
  mockUpdates.reloadAsync.mockReset().mockResolvedValue(undefined);
  mockApplication.getInstallationTimeAsync.mockReset().mockResolvedValue(new Date(1000));
});

afterEach(() => {
  (global as any).__DEV__ = true;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('first open of a new install', () => {
  it('downloads the update and restarts into it before the app opens', async () => {
    const state = launch();
    expect(isFirstLaunchUpdatePending()).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
    expect(state.open).toBe(false);
  });

  it('opens straight away when there is no update', async () => {
    mockUpdates.checkForUpdateAsync.mockResolvedValue({ isAvailable: false });
    const state = launch();
    await jest.advanceTimersByTimeAsync(0);
    expect(state.open).toBe(true);
    expect(isFirstLaunchUpdatePending()).toBe(false);
    expect(mockUpdates.fetchUpdateAsync).not.toHaveBeenCalled();
  });

  it.each(['checkForUpdateAsync', 'fetchUpdateAsync', 'reloadAsync'] as const)(
    'opens when %s fails',
    async method => {
      mockUpdates[method].mockRejectedValue(new Error('offline'));
      const state = launch();
      await jest.advanceTimersByTimeAsync(0);
      expect(state.open).toBe(true);
    }
  );

  it('opens at the limit on a slow download, and never restarts after that', async () => {
    let finishDownload: (result: { isNew: boolean }) => void = () => {};
    mockUpdates.fetchUpdateAsync.mockReturnValue(
      new Promise(resolve => {
        finishDownload = resolve;
      })
    );
    const state = launch();
    await jest.advanceTimersByTimeAsync(FIRST_LAUNCH_UPDATE_MAX_WAIT_MS - 1);
    expect(state.open).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(state.open).toBe(true);

    finishDownload({ isNew: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['is accepted but never happens', async () => undefined],
    ['never answers', never],
  ])('opens if the restart %s', async (_name, reload) => {
    mockUpdates.reloadAsync.mockImplementation(reload);
    const state = launch();
    await jest.advanceTimersByTimeAsync(FIRST_LAUNCH_RELOAD_GRACE_MS - 1);
    expect(state.open).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(state.open).toBe(true);
  });
});

describe('only once per install of a build', () => {
  it('does not try again, so it cannot loop', async () => {
    launch();
    await jest.advanceTimersByTimeAsync(0);
    const second = launch();
    await jest.advanceTimersByTimeAsync(0);
    expect(second.open).toBe(true);
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
    expect(mockUpdates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('does not restart when the attempt cannot be recorded', async () => {
    mockSetItem.mockRejectedValue(new Error('disk full'));
    const state = launch();
    await jest.advanceTimersByTimeAsync(0);
    expect(state.open).toBe(true);
    expect(mockUpdates.reloadAsync).not.toHaveBeenCalled();
  });

  it('waits on a new phone even when a backup restored the record', async () => {
    launch();
    await jest.advanceTimersByTimeAsync(0);
    mockApplication.getInstallationTimeAsync.mockResolvedValue(new Date(2000));
    launch();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockUpdates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

describe('launches with nothing to wait for', () => {
  it.each([
    ['already running an update', { isEmbeddedLaunch: false }],
    ['updates are off', { isEnabled: false }],
    ['the newest update just failed to start', { isEmergencyLaunch: true }],
  ])('passes straight through when %s', (_name, overrides) => {
    Object.assign(mockUpdates, overrides);
    resetFirstLaunchUpdateForTests();
    // Synchronous: the first render already mounts the app.
    expect(isFirstLaunchUpdatePending()).toBe(false);
  });

  it('passes straight through in development', () => {
    (global as any).__DEV__ = true;
    resetFirstLaunchUpdateForTests();
    expect(isFirstLaunchUpdatePending()).toBe(false);
  });
});

describe('root layout wiring', () => {
  const layout = fs.readFileSync(path.resolve(__dirname, '../../../app/_layout.tsx'), 'utf8');

  it('mounts no part of the app until the wait is over', () => {
    const gate = layout.indexOf('<FirstLaunchUpdateGate>');
    const app = layout.indexOf('<LayoutContent />');
    expect(gate).toBeGreaterThan(-1);
    expect(app).toBeGreaterThan(gate);
    expect(layout.indexOf('</FirstLaunchUpdateGate>')).toBeGreaterThan(app);
  });

  it('counts the open and reads the install link only after it', () => {
    const waited = layout.indexOf('await runFirstLaunchUpdate()');
    expect(waited).toBeGreaterThan(-1);
    expect(layout.indexOf("trackEvent('app_opened'")).toBeGreaterThan(waited);
    expect(layout.indexOf('void captureInstallHandoff()')).toBeGreaterThan(waited);
  });
});
