/** When startup counts as interactive: navigation, a ready first screen, or the cap. */
type Loaded = {
  whenFirstScreenSettled: (ms: number) => Promise<void>;
  markInitialNavigationDone: () => void;
  markLaunchReady: (reason: 'sign_in' | 'home') => void;
};

function load(): Loaded {
  let loaded!: Loaded;
  jest.isolateModules(() => {
    loaded = {
      ...require('../../../lib/launch/first-screen-settled'),
      ...require('../../../app/initial-navigation/initialNavigation'),
      ...require('../../../lib/launch/launch-state'),
    };
  });
  return loaded;
}

async function settledAfter(start: (m: Loaded) => void, advanceMs: number): Promise<boolean> {
  const m = load();
  let settled = false;
  void m.whenFirstScreenSettled(3000).then(() => {
    settled = true;
  });
  start(m);
  await jest.advanceTimersByTimeAsync(advanceMs);
  return settled;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('the sign-in form settles startup without any navigation (#1185)', async () => {
  expect(await settledAfter(m => m.markLaunchReady('sign_in'), 0)).toBe(true);
});

test('navigating away from the gate settles it', async () => {
  expect(await settledAfter(m => m.markInitialNavigationDone(), 0)).toBe(true);
});

test('with neither, it waits for the cap and no longer', async () => {
  expect(await settledAfter(() => {}, 2999)).toBe(false);
  expect(await settledAfter(() => {}, 3000)).toBe(true);
});

test('settles at once when the screen was already up', async () => {
  const m = load();
  m.markLaunchReady('home');
  await expect(m.whenFirstScreenSettled(3000)).resolves.toBeUndefined();
});
