// __tests__/lib/posthog.test.ts
// Tests for the PostHog analytics wrapper in lib/posthog.ts

describe('lib/posthog — no POSTHOG_KEY (default test env)', () => {
  let posthogModule: typeof import('../../lib/posthog');

  beforeAll(() => {
    // EXPO_PUBLIC_POSTHOG_KEY is not set in the test environment, so _posthog is null.
    posthogModule = require('../../lib/posthog');
  });

  afterAll(() => {
    jest.resetModules();
  });

  test('getPostHog returns null when key is not set', () => {
    expect(posthogModule.getPostHog()).toBeNull();
  });

  test('isPostHogReady returns false when key is not set', () => {
    expect(posthogModule.isPostHogReady()).toBe(false);
  });

  test('capture is a no-op when client is null', () => {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => posthogModule.capture('test_event', { foo: 'bar' })).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('capture logs a warning in __DEV__ when client is null', () => {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    posthogModule.capture('test_event');
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('capture called before client ready'),
      'test_event'
    );
    consoleSpy.mockRestore();
  });

  test('identify is a no-op when client is null', () => {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => posthogModule.identify('user-1', { name: 'Test' })).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('identify logs a warning in __DEV__ when client is null', () => {
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    posthogModule.identify('user-1');
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('identify called before client ready')
    );
    consoleSpy.mockRestore();
  });

  test('setPersonProperties is a no-op when client is null', () => {
    expect(() => posthogModule.setPersonProperties({ plan: 'pro' })).not.toThrow();
  });

  test('captureException is a no-op when client is null', () => {
    expect(() => posthogModule.captureException(new Error('boom'))).not.toThrow();
  });

  test('register is a no-op when client is null', () => {
    expect(() => posthogModule.register({ app_version: '1.0' })).not.toThrow();
  });

  test('screen falls back to capture when client is null', () => {
    // screen() calls capture() internally when _posthog is null
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => posthogModule.screen('HomeScreen', { referrer: 'push' })).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('reset is a no-op when client is null', () => {
    expect(() => posthogModule.reset()).not.toThrow();
  });

  test('flush resolves without throwing when client is null', async () => {
    await expect(posthogModule.flush()).resolves.toBeUndefined();
  });

  test('default export returns null when key is not set', () => {
    const getPostHog = posthogModule.default;
    expect(typeof getPostHog).toBe('function');
    expect(getPostHog()).toBeNull();
  });

  test.each([
    ['jordanmag11@yahoo.com', true],
    [' SUPPORT@BOUNTYFINDER.APP ', true],
    ['e2e+bountyfinder+ios@example.com', true],
    ['customer@example.com', false],
  ])('classifies internal email %s', (email, expected) => {
    expect(posthogModule.isInternalEmail(email)).toBe(expected);
  });
});

describe('lib/posthog — with POSTHOG_KEY set', () => {
  const mockCapture = jest.fn();
  const mockCaptureException = jest.fn();
  const mockIdentify = jest.fn();
  const mockScreen = jest.fn();
  const mockReset = jest.fn();
  const mockFlush = jest.fn().mockResolvedValue(undefined);
  const mockRegister = jest.fn();
  const mockAlias = jest.fn();
  const mockGetDistinctId = jest.fn(() => 'anon-distinct-id');
  const mockGetAnonymousId = jest.fn(() => 'anon-distinct-id');
  const mockSetPersonProperties = jest.fn();
  const mockSet = jest.fn();

  const MockPostHog = jest.fn().mockImplementation(() => ({
    capture: mockCapture,
    captureException: mockCaptureException,
    identify: mockIdentify,
    alias: mockAlias,
    getDistinctId: mockGetDistinctId,
    getAnonymousId: mockGetAnonymousId,
    screen: mockScreen,
    reset: mockReset,
    flush: mockFlush,
    register: mockRegister,
    setPersonProperties: mockSetPersonProperties,
    $set: mockSet,
  }));

  let posthogModule: typeof import('../../lib/posthog');

  beforeAll(() => {
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-posthog-key';
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: MockPostHog,
        useFeatureFlag: jest.fn(),
      }));
      posthogModule = require('../../lib/posthog');
    });
  });

  afterAll(() => {
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // syncInternalFlag's dedupe cache is module-level state that otherwise
    // survives between tests (the module is `require`d once in beforeAll
    // above, not reset per test). reset() clears it — see lib/posthog.ts —
    // so every test starts as if no flag had been synced yet, regardless of
    // execution order or which prior test touched which userId.
    posthogModule.reset();
    jest.clearAllMocks();
  });

  test('getPostHog returns a client instance when key is set', () => {
    expect(posthogModule.getPostHog()).not.toBeNull();
  });

  test('isPostHogReady returns true when client is initialized', () => {
    expect(posthogModule.isPostHogReady()).toBe(true);
  });

  test('capture calls client.capture with event and properties', () => {
    posthogModule.capture('bounty_created', { bounty_id: '123' });
    expect(mockCapture).toHaveBeenCalledWith('bounty_created', { bounty_id: '123' });
  });

  test('capture calls client.capture with event only when no properties', () => {
    posthogModule.capture('app_opened');
    expect(mockCapture).toHaveBeenCalledWith('app_opened', undefined);
  });

  test('identify calls client.identify with userId and properties', () => {
    posthogModule.identify('user-42', { email: 'test@example.com' });
    // An email-list miss asserts nothing: profiles.is_internal decides, via
    // syncInternalFlag once the profile loads.
    expect(mockIdentify).toHaveBeenCalledWith('user-42', { email: 'test@example.com' });
    expect(mockRegister).not.toHaveBeenCalledWith({ is_internal: false });
  });

  test('syncInternalFlag tags events and the person from profiles.is_internal, once per value', () => {
    posthogModule.syncInternalFlag('user-42', true);
    posthogModule.syncInternalFlag('user-42', true);

    expect(mockRegister).toHaveBeenCalledWith({ is_internal: true });
    expect(mockCapture).toHaveBeenCalledWith('$set', { $set: { is_internal: true } });
    expect(mockCapture).toHaveBeenCalledTimes(1);

    posthogModule.syncInternalFlag('user-42', false);
    expect(mockRegister).toHaveBeenCalledWith({ is_internal: false });
    expect(mockCapture).toHaveBeenCalledTimes(2);
  });

  // DQ-10: bounty / application events carry the status the account had when
  // they happened. Event-level only: a person property would rewrite history
  // once the account is banned.
  test('syncAccountStatus stamps later events with account_status, once per value', () => {
    posthogModule.syncAccountStatus('user-42', 'active');
    posthogModule.syncAccountStatus('user-42', 'active');
    expect(mockRegister).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledWith({ account_status: 'active' });

    posthogModule.syncAccountStatus('user-42', 'suspended');
    expect(mockRegister).toHaveBeenLastCalledWith({ account_status: 'suspended' });
    expect(mockCapture).not.toHaveBeenCalled();
  });

  test('syncAccountStatus registers again for the next user after logout', () => {
    posthogModule.syncAccountStatus('user-42', 'active');
    posthogModule.reset();
    mockRegister.mockClear();
    posthogModule.syncAccountStatus('user-42', 'active');
    expect(mockRegister).toHaveBeenCalledWith({ account_status: 'active' });
  });

  test('identify never aliases — the SDK merges anonymous to identified itself', () => {
    // Current id is still the anonymous id, the normal first sign-in case.
    posthogModule.identify('user-42', { email: 'test@example.com' });
    expect(mockAlias).not.toHaveBeenCalled();
  });

  test('identify resets before identifying a different already-identified user', () => {
    // Shared or account-switch device: the SDK still holds a prior user id.
    mockGetDistinctId.mockReturnValue('old-user');
    mockGetAnonymousId.mockReturnValue('anon-distinct-id');
    posthogModule.identify('new-user', { email: 'test@example.com' });
    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(mockReset.mock.invocationCallOrder[0]).toBeLessThan(
      mockIdentify.mock.invocationCallOrder[0]
    );
    expect(mockIdentify).toHaveBeenCalledWith('new-user', { email: 'test@example.com' });
    mockGetDistinctId.mockReturnValue('anon-distinct-id');
    mockGetAnonymousId.mockReturnValue('anon-distinct-id');
  });

  test('identify does not reset when the current id is still anonymous', () => {
    mockGetDistinctId.mockReturnValue('anon-distinct-id');
    mockGetAnonymousId.mockReturnValue('anon-distinct-id');
    posthogModule.identify('user-42', { email: 'test@example.com' });
    expect(mockReset).not.toHaveBeenCalled();
  });

  test('identify does not reset when re-identifying the same user', () => {
    mockGetDistinctId.mockReturnValue('user-42');
    mockGetAnonymousId.mockReturnValue('anon-distinct-id');
    posthogModule.identify('user-42', { email: 'test@example.com' });
    expect(mockReset).not.toHaveBeenCalled();
    mockGetDistinctId.mockReturnValue('anon-distinct-id');
  });

  test.each([
    'jordanmag11@yahoo.com',
    ' SUPPORT@BOUNTYFINDER.APP ',
    'e2e+bountyfinder+ios@example.com',
  ])('identify marks internal email %s on the person and subsequent events', email => {
    posthogModule.identify('internal-user', { email });

    expect(mockIdentify).toHaveBeenCalledWith('internal-user', {
      email,
      is_internal: true,
    });
    expect(mockRegister).toHaveBeenCalledWith({ is_internal: true });
  });

  test('identify calls client.identify with only userId', () => {
    posthogModule.identify('user-42');
    expect(mockIdentify).toHaveBeenCalledWith('user-42', undefined);
  });

  test('captureException calls client.captureException with error and properties', () => {
    const error = new Error('boundary crash');
    posthogModule.captureException(error, { boundary: 'chat_detail' });
    expect(mockCaptureException).toHaveBeenCalledWith(error, { boundary: 'chat_detail' });
  });

  test('setPersonProperties calls client.capture with $set payload', () => {
    posthogModule.setPersonProperties({ tier: 'premium' });
    expect(mockCapture).toHaveBeenCalledWith('$set', { $set: { tier: 'premium' } });
  });

  test('setPersonPropertiesOnce uses PostHog setPersonProperties $set_once channel', () => {
    posthogModule.setPersonPropertiesOnce({ initial_utm_source: 'reddit' });
    expect(mockSetPersonProperties).toHaveBeenCalledWith(undefined, {
      initial_utm_source: 'reddit',
    });
  });

  test('register calls client.register', () => {
    posthogModule.register({ app_version: '2.0' });
    expect(mockRegister).toHaveBeenCalledWith({ app_version: '2.0' });
  });

  test('screen calls client.screen', () => {
    posthogModule.screen('HomeScreen', { source: 'tab' });
    expect(mockScreen).toHaveBeenCalledWith('HomeScreen', { source: 'tab' });
  });

  test('screen forwards a timestamp so a settled view keeps the time it appeared', () => {
    const appearedAt = new Date('2026-11-24T12:00:00.000Z');
    posthogModule.screen('HomeScreen', { source: 'tab' }, { timestamp: appearedAt });
    expect(mockScreen).toHaveBeenCalledWith('HomeScreen', { source: 'tab' }, { timestamp: appearedAt });
  });

  test('reset calls client.reset', () => {
    posthogModule.reset();
    expect(mockReset).toHaveBeenCalled();
  });

  test('flush calls client.flush and resolves', async () => {
    await posthogModule.flush();
    expect(mockFlush).toHaveBeenCalled();
  });

  test('capture handles client.capture throwing gracefully', () => {
    mockCapture.mockImplementationOnce(() => {
      throw new Error('network error');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.capture('test_event')).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('capture failed'),
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });

  test('identify handles client.identify throwing gracefully', () => {
    mockIdentify.mockImplementationOnce(() => {
      throw new Error('network error');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.identify('user-1')).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('setPersonProperties handles client.capture throwing gracefully', () => {
    mockCapture.mockImplementationOnce(() => {
      throw new Error('fail');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.setPersonProperties({ a: 'b' })).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('register handles client.register throwing gracefully', () => {
    mockRegister.mockImplementationOnce(() => {
      throw new Error('fail');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.register({ key: 'val' })).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('screen handles client.screen throwing gracefully', () => {
    mockScreen.mockImplementationOnce(() => {
      throw new Error('fail');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.screen('TestScreen')).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('reset handles client.reset throwing gracefully', () => {
    mockReset.mockImplementationOnce(() => {
      throw new Error('fail');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.reset()).not.toThrow();
    consoleSpy.mockRestore();
  });

  test('flush handles client.flush throwing gracefully', async () => {
    mockFlush.mockRejectedValueOnce(new Error('flush failed'));
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(posthogModule.flush()).resolves.toBeUndefined();
    consoleSpy.mockRestore();
  });

  test('captureException handles client.captureException throwing gracefully', () => {
    mockCaptureException.mockImplementationOnce(() => {
      throw new Error('posthog error');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => posthogModule.captureException(new Error('boom'))).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('captureException failed'),
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });
});

describe('lib/posthog — screen falls back to capture when screen method missing', () => {
  const mockCapture = jest.fn();
  const MockPostHogNoScreen = jest.fn().mockImplementation(() => ({
    capture: mockCapture,
    identify: jest.fn(),
    reset: jest.fn(),
    flush: jest.fn(),
    register: jest.fn(),
    // no .screen method
  }));

  let posthogModule: typeof import('../../lib/posthog');

  beforeAll(() => {
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-key-no-screen';
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: MockPostHogNoScreen,
        useFeatureFlag: jest.fn(),
      }));
      posthogModule = require('../../lib/posthog');
    });
  });

  afterAll(() => {
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
  });

  test('screen falls back to capture when client lacks .screen method', () => {
    posthogModule.screen('ProfileScreen', { tab: 'info' });
    expect(mockCapture).toHaveBeenCalledWith('screen_view', {
      screen_name: 'ProfileScreen',
      tab: 'info',
    });
  });
});

describe('lib/posthog — initialization failure (require throws)', () => {
  let posthogModule: typeof import('../../lib/posthog');

  beforeAll(() => {
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-key-broken';
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: class {
          constructor() {
            throw new Error('native module unavailable');
          }
        },
        useFeatureFlag: jest.fn(),
      }));
      posthogModule = require('../../lib/posthog');
    });
    consoleSpy.mockRestore();
  });

  afterAll(() => {
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
  });

  test('getPostHog returns null when require throws', () => {
    expect(posthogModule.getPostHog()).toBeNull();
  });

  test('isPostHogReady returns false when initialization failed', () => {
    expect(posthogModule.isPostHogReady()).toBe(false);
  });
});

describe('lib/posthog — session replay configuration', () => {
  const MockPostHog = jest.fn().mockImplementation(() => ({
    capture: jest.fn(),
    register: jest.fn(),
  }));

  let options: any;

  beforeAll(() => {
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-key-replay';
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: MockPostHog,
        useFeatureFlag: jest.fn(),
      }));
      require('../../lib/posthog');
    });
    options = MockPostHog.mock.calls[0]?.[1];
  });

  afterAll(() => {
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
  });

  test('constructs exactly one PostHog client', () => {
    expect(MockPostHog).toHaveBeenCalledTimes(1);
  });

  test('session replay is enabled', () => {
    expect(options.enableSessionReplay).toBe(true);
  });

  test('session replay records every session', () => {
    expect(options.sessionReplayConfig.sampleRate).toBe(1);
  });

  test('session replay masks all text inputs and all images', () => {
    expect(options.sessionReplayConfig).toEqual(
      expect.objectContaining({
        maskAllTextInputs: true,
        maskAllImages: true,
        maskAllSandboxedViews: true,
        captureLog: false,
      })
    );
  });

  test('enabling replay preserves the pre-existing client options', () => {
    expect(options.host).toBe(
      process.env.EXPO_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com'
    );
    expect(options.personProfiles).toBe('identified_only');
    expect(options.captureAppLifecycleEvents).toBe(true);
    expect(options.errorTracking.autocapture.console).toBe(false);
  });

  test('before_send drops the SDK duplicate "Application Opened" and nothing else', () => {
    expect(options.before_send({ event: 'Application Opened', properties: {} })).toBeNull();
    for (const name of ['app_opened', 'Application Installed', 'Application Updated', '$screen']) {
      expect(options.before_send({ event: name, properties: {} })).toEqual(
        expect.objectContaining({ event: name })
      );
    }
    expect(options.before_send(null)).toBeNull();
  });

  test('before_send tags events the constructor queued before register() ran', () => {
    const tagged = options.before_send({ event: 'Application Installed', properties: { build: '96' } });
    expect(tagged.properties).toEqual({
      build: '96',
      app_env: 'development',
      platform: 'ios',
      app_build: '1',
      eas_update_id: 'embedded',
    });
    expect(options.before_send({ event: 'Application Installed' }).properties).toEqual({
      app_env: 'development',
      platform: 'ios',
      app_build: '1',
      eas_update_id: 'embedded',
    });
  });

  test('before_send leaves an app_env that is already set alone', () => {
    const event = { event: 'app_opened', properties: { app_env: 'production' } };
    expect(options.before_send(event).properties.app_env).toBe('production');
  });

  test('before_send leaves platform and app_build that are already set alone', () => {
    const event = { event: 'app_opened', properties: { platform: 'android', app_build: '200' } };
    expect(options.before_send(event).properties).toMatchObject({
      platform: 'android',
      app_build: '200',
    });
  });


  describe('$exception events', () => {
    const globalDev = global as unknown as { __DEV__: boolean };
    const originalDev = globalDev.__DEV__;
    afterEach(() => {
      globalDev.__DEV__ = originalDev;
    });

    test('are dropped from dev bundles', () => {
      globalDev.__DEV__ = true;
      expect(options.before_send({ event: '$exception', properties: {} })).toBeNull();
      expect(options.before_send({ event: 'app_opened', properties: {} })).not.toBeNull();
    });

    test('are kept in release builds', () => {
      globalDev.__DEV__ = false;
      expect(options.before_send({ event: '$exception', properties: {} })).toEqual(
        expect.objectContaining({ event: '$exception' })
      );
    });
  });
});

describe('lib/posthog — exception autocapture', () => {
  test('captures uncaught exceptions and rejections on every device, never console', () => {
    const MockPostHog = jest.fn().mockImplementation(() => ({
      capture: jest.fn(),
      register: jest.fn(),
    }));
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-key-errors';
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: MockPostHog,
        useFeatureFlag: jest.fn(),
      }));
      require('../../lib/posthog');
    });
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
    expect(MockPostHog.mock.calls[0]?.[1].errorTracking.autocapture).toEqual({
      uncaughtExceptions: true,
      unhandledRejections: true,
      console: false,
    });
  });
});

describe('lib/posthog — device-level properties survive reset()', () => {
  const load = (persistedProps?: Record<string, unknown>) => {
    const client = {
      capture: jest.fn(),
      identify: jest.fn(),
      register: jest.fn(),
      reset: jest.fn(),
      getDistinctId: jest.fn(() => 'anon'),
      getAnonymousId: jest.fn(() => 'anon'),
      getPersistedProperty: jest.fn((key: string) => (key === 'props' ? persistedProps : undefined)),
    };
    let mod: typeof import('../../lib/posthog') | undefined;
    process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-key-device';
    jest.isolateModules(() => {
      jest.doMock('posthog-react-native', () => ({
        PostHog: jest.fn(() => client),
        useFeatureFlag: jest.fn(),
      }));
      mod = require('../../lib/posthog');
    });
    delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
    const startupRegisters = [...client.register.mock.calls];
    client.register.mockClear();
    return { client, mod: mod!, startupRegisters };
  };

  test('platform and app_build are super properties from startup, so SDK events carry them', () => {
    const { startupRegisters } = load();
    expect(startupRegisters).toEqual([[{ app_env: 'development', platform: 'ios', app_build: '1', eas_update_id: 'embedded' }]]);
  });

  test('events say which over-the-air update they came from', () => {
    jest.doMock('expo-updates', () => ({ updateId: '01a2969c-2383-7320-a4b8-feefd2d6f2fb' }));
    try {
      const { startupRegisters } = load();
      expect(startupRegisters[0][0]).toMatchObject({
        eas_update_id: '01a2969c-2383-7320-a4b8-feefd2d6f2fb',
      });
    } finally {
      jest.dontMock('expo-updates');
    }
  });

  test('reset() re-registers the device properties, and only those on an ordinary device', () => {
    const { client, mod } = load();
    mod.reset();
    expect(client.reset).toHaveBeenCalledTimes(1);
    expect(client.register).toHaveBeenCalledWith({
      app_env: 'development',
      platform: 'ios',
      app_build: '1',
      eas_update_id: 'embedded',
    });
    expect(client.register).not.toHaveBeenCalledWith({ internal_device: true });
  });

  test('an internal profile marks the device, and logout keeps the mark', () => {
    const { client, mod } = load();
    mod.syncInternalFlag('tester', true);
    expect(client.register).toHaveBeenCalledWith({ internal_device: true });
    client.register.mockClear();
    mod.reset();
    expect(client.register).toHaveBeenCalledWith({ internal_device: true });
  });

  test('a non-internal profile never marks the device', () => {
    const { client, mod } = load();
    mod.syncInternalFlag('user', false);
    mod.reset();
    expect(client.register).not.toHaveBeenCalledWith({ internal_device: true });
  });

  test('a device marked in an earlier launch stays marked after reset()', () => {
    const { client, mod } = load({ internal_device: true, app_env: 'production' });
    mod.reset();
    expect(client.register).toHaveBeenCalledWith({ internal_device: true });
  });

  test('an internal email marks the device', () => {
    const { client, mod } = load();
    mod.identify('tester', { email: 'jordanmag11@yahoo.com' });
    expect(client.register).toHaveBeenCalledWith({ internal_device: true });
  });
});
