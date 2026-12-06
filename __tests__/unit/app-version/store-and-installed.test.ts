/**
 * Store routing (lib/app-version/store-links.ts) and installed-binary
 * detection (lib/app-version/installed-app.ts), including why an OTA update
 * can never satisfy the gate.
 */

describe('store routing', () => {
  const { openStoreListing, storeTargets, APP_STORE_URL, PLAY_STORE_URL } = jest.requireActual(
    '../../../lib/app-version/store-links'
  ) as typeof import('../../../lib/app-version/store-links');

  it('uses the repo-configured listings (eas.json ascAppId, app.json android.package)', () => {
    expect(APP_STORE_URL).toBe('https://apps.apple.com/app/id6756679797');
    expect(PLAY_STORE_URL).toBe(
      'https://play.google.com/store/apps/details?id=app.bountyfinder.BOUNTYExpo'
    );
  });

  it('iOS: App Store app first, then the https listing; never a Play URL', () => {
    const urls = storeTargets('ios').map(t => t.url);
    expect(urls).toEqual([
      'itms-apps://apps.apple.com/app/id6756679797',
      'https://apps.apple.com/app/id6756679797',
    ]);
    expect(urls.join(' ')).not.toMatch(/play\.google|market:/);
  });

  it('Android: Play Store app first, then the https listing; never an Apple URL', () => {
    const urls = storeTargets('android').map(t => t.url);
    expect(urls).toEqual([
      'market://details?id=app.bountyfinder.BOUNTYExpo',
      'https://play.google.com/store/apps/details?id=app.bountyfinder.BOUNTYExpo',
    ]);
    expect(urls.join(' ')).not.toMatch(/apple\.com|itms/);
  });

  it('opens the native store when it can', async () => {
    const openURL = jest.fn().mockResolvedValue(true);
    const result = await openStoreListing('android', openURL);
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith('market://details?id=app.bountyfinder.BOUNTYExpo');
    expect(result).toMatchObject({ opened: true, attempts: 1, target: { kind: 'native' } });
  });

  it('falls back to the browser listing when the store app is missing', async () => {
    const openURL = jest
      .fn()
      .mockRejectedValueOnce(new Error('No Activity found to handle Intent'))
      .mockResolvedValueOnce(true);
    const result = await openStoreListing('android', openURL);
    expect(openURL).toHaveBeenLastCalledWith(PLAY_STORE_URL);
    expect(result).toMatchObject({ opened: true, attempts: 2, target: { kind: 'web' } });
  });

  it('reports failure (without throwing) when nothing opens', async () => {
    const openURL = jest.fn().mockRejectedValue(new Error('nope'));
    await expect(openStoreListing('ios', openURL)).resolves.toEqual({
      opened: false,
      target: null,
      attempts: 2,
    });
  });
});

describe('installed binary', () => {
  const g = globalThis as { __DEV__?: boolean };
  const originalDev = g.__DEV__;

  afterEach(() => {
    g.__DEV__ = originalDev;
    jest.resetModules();
  });

  function load(opts: {
    os?: string;
    native?: Record<string, unknown>;
    expoConfigVersion?: string;
    env?: string;
    dev?: boolean;
    channel?: string | null;
  }) {
    jest.resetModules();
    // Default to a release build; jest itself runs with __DEV__ = true.
    g.__DEV__ = opts.dev ?? false;
    // Fresh registry -> fresh react-native mock; set the OS on that instance.
    (require('react-native').Platform as { OS: string }).OS = opts.os ?? 'ios';
    jest.doMock('expo-updates', () => ({
      channel: opts.channel === undefined ? 'production' : opts.channel,
    }));
    jest.doMock('expo-application', () => ({
      nativeApplicationVersion: '2.2.4',
      nativeBuildVersion: '131',
      ...opts.native,
    }));
    jest.doMock('expo-constants', () => ({
      __esModule: true,
      default: {
        executionEnvironment: opts.env ?? 'standalone',
        // What an OTA update's manifest would carry. Must be ignored.
        expoConfig: { version: opts.expoConfigVersion ?? '9.9.9' },
      },
    }));
    return require('../../../lib/app-version/installed-app') as typeof import('../../../lib/app-version/installed-app');
  }

  it('reads the NATIVE version, not the OTA manifest version', () => {
    const { getInstalledApp } = load({ expoConfigVersion: '3.0.0' });
    expect(getInstalledApp()).toEqual({ platform: 'ios', version: '2.2.4', build: '131' });
  });

  it('reports android when running on Android', () => {
    const { getInstalledApp } = load({
      os: 'android',
      native: { nativeApplicationVersion: '2.2.3', nativeBuildVersion: '88' },
    });
    expect(getInstalledApp()).toEqual({ platform: 'android', version: '2.2.3', build: '88' });
  });

  it('is not enforced on web or in Expo Go', () => {
    expect(load({ os: 'web' }).isEnforceableRuntime()).toBe(false);
    expect(load({ os: 'web' }).getInstalledApp()).toBeNull();
    expect(load({ env: 'storeClient' }).isEnforceableRuntime()).toBe(false);
    expect(load({ env: 'standalone' }).isEnforceableRuntime()).toBe(true);
    expect(load({ os: 'android', env: 'standalone' }).isEnforceableRuntime()).toBe(true);
  });

  it('is not enforced in development builds', () => {
    // Metro-served debug bundle (incl. local `expo run:*`, which has no channel).
    expect(load({ dev: true, channel: null }).isEnforceableRuntime()).toBe(false);
    expect(load({ os: 'android', dev: true }).isEnforceableRuntime()).toBe(false);
    // eas.json development profile running a published (non-__DEV__) bundle.
    expect(load({ channel: 'development' }).isEnforceableRuntime()).toBe(false);
    expect(load({ channel: 'development' }).isDevelopmentBuild()).toBe(true);
  });

  it('is still enforced in beta and production release builds', () => {
    expect(load({ channel: 'production' }).isEnforceableRuntime()).toBe(true);
    expect(load({ channel: 'beta' }).isEnforceableRuntime()).toBe(true);
    // Release binary with no channel (no expo-updates config) is still a release.
    expect(load({ channel: null }).isEnforceableRuntime()).toBe(true);
  });

  it('unknown native version stays null (evaluator fails open)', () => {
    const { getInstalledApp } = load({ native: { nativeApplicationVersion: null, nativeBuildVersion: null } });
    expect(getInstalledApp()).toEqual({ platform: 'ios', version: null, build: null });
  });
});
