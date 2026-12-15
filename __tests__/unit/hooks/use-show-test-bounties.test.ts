import { act, renderHook, waitFor } from '@testing-library/react-native';
import * as React from 'react';

const PROD = 'https://xwlwqzzphmmhghiqvkeu.supabase.co';
const STAGING = 'https://gwumwpoomwvkjyibdmpj.supabase.co';

/** A fresh copy of the module (its value is app-wide state), on the same React. */
function load(url: string, saved: string | null | Promise<string | null> = null) {
  const outerReact = React;
  const setItem = jest.fn().mockResolvedValue(undefined);
  let mod: any;
  jest.isolateModules(() => {
    jest.doMock('react', () => outerReact);
    jest.doMock('../../../lib/config', () => ({ config: { supabase: { url } } }));
    jest.doMock('@react-native-async-storage/async-storage', () => ({
      __esModule: true,
      default: { getItem: jest.fn(() => Promise.resolve(saved)), setItem },
    }));
    mod = require('../../../hooks/useShowTestBounties');
  });
  return { useShowTestBounties: mod.useShowTestBounties, defaultFor: mod.defaultShowTestBounties, setItem };
}

it.each([
  ['production', PROD, false],
  ['staging', STAGING, true],
  ['an unknown project', 'https://somethingelse.supabase.co', false],
  ['no url', '', false],
])('default on %s', (_name, url, expected) => {
  expect(load(PROD).defaultFor(url)).toBe(expected);
});

it('a switch flipped in Settings reaches the already-mounted feed', async () => {
  const { useShowTestBounties, setItem } = load(PROD);
  const feed = renderHook(() => useShowTestBounties());
  const settings = renderHook(() => useShowTestBounties());
  await act(async () => {});
  expect(feed.result.current.showTestBounties).toBe(false);
  act(() => settings.result.current.setShowTestBounties(true));
  expect(feed.result.current.showTestBounties).toBe(true);
  expect(setItem).toHaveBeenCalledWith('BE:showTestBounties', 'true');
});

it('a saved "off" wins over the staging default', async () => {
  const { useShowTestBounties } = load(STAGING, 'false');
  const feed = renderHook(() => useShowTestBounties());
  await waitFor(() => expect(feed.result.current.showTestBounties).toBe(false));
});

it('a pick made before the saved value loads is kept', async () => {
  let resolve!: (v: string) => void;
  const { useShowTestBounties } = load(PROD, new Promise<string>(r => (resolve = r)));
  const feed = renderHook(() => useShowTestBounties());
  act(() => feed.result.current.setShowTestBounties(true));
  await act(async () => resolve('false'));
  expect(feed.result.current.showTestBounties).toBe(true);
});
