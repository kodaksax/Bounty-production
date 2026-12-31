/**
 * Anyone can send the app a link, so reading one must take time in proportion
 * to its length.
 *
 * `query-string@7`, which expo-router and React Navigation depend on, decodes
 * badly percent-encoded values very slowly: a few hundred characters block the
 * JS thread for seconds. expo-router reads incoming links with URLSearchParams
 * instead, so links never reach that code. This pins it, mainly so an Expo SDK
 * upgrade cannot change the parser unnoticed (#1187).
 */
import { getStateFromPath } from 'expo-router/build/fork/getStateFromPath';

// The router only takes its config check from here; jest.setup.js mocks the
// module without it.
jest.mock('@react-navigation/native', () => ({ validatePathConfig: () => {} }));

// The URL implementation the app runs: index.js loads
// react-native-url-polyfill, which is built on this package.
const deviceUrl = require('whatwg-url-without-unicode');

const config = { screens: { search: 'search' } } as any;

function paramsFor(path: string): Record<string, unknown> {
  const state = getStateFromPath(path, config) as any;
  return state.routes[0].params;
}

describe('reading the query of an incoming link', () => {
  const nodeURL = global.URL;
  const nodeURLSearchParams = global.URLSearchParams;

  beforeAll(() => {
    global.URL = deviceUrl.URL;
    global.URLSearchParams = deviceUrl.URLSearchParams;
  });

  afterAll(() => {
    global.URL = nodeURL;
    global.URLSearchParams = nodeURLSearchParams;
  });

  it('reads ordinary parameters', () => {
    expect(paramsFor('/search?q=lawn%20care&near=me')).toMatchObject({
      q: 'lawn care',
      near: 'me',
    });
  });

  it('reads badly encoded input quickly', () => {
    // About 600 characters. query-string takes several seconds on this.
    const hostile = '%ea%ea%ff'.repeat(66);

    const started = Date.now();
    const params = paramsFor(`/search?q=${hostile}`);

    expect(Date.now() - started).toBeLessThan(2000);
    expect(typeof params.q).toBe('string');
  });
});
