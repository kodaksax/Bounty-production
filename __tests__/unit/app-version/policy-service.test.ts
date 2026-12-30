/**
 * Remote policy fetch + cache (lib/app-version/policy-service.ts).
 */

const mockIntegrity = jest.fn(() => ({ ok: true }));
const mockConfig = { supabase: { url: 'https://abcdproject.supabase.co', anonKey: 'anon-key' } };

jest.mock('../../../lib/config', () => ({
  config: mockConfig,
  supabaseKeyOnlyHeaders: jest.requireActual('../../../lib/config').supabaseKeyOnlyHeaders,
}));
jest.mock('../../../lib/config/env-guard', () => ({
  checkEnvironmentIntegrity: (...args: unknown[]) => mockIntegrity(...(args as [])),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  CACHE_MAX_AGE_MS,
  fetchRemotePolicy,
  readCachedPolicy,
  readLastBlocked,
  writeCachedPolicy,
  writeLastBlocked,
} from '../../../lib/app-version/policy-service';

beforeEach(() => {
  mockIntegrity.mockReturnValue({ ok: true });
  mockConfig.supabase.url = 'https://abcdproject.supabase.co';
  mockConfig.supabase.anonKey = 'anon-key';
});

const jsonResponse = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

describe('fetchRemotePolicy', () => {
  beforeEach(() => {
    mockIntegrity.mockReturnValue({ ok: true });
    mockConfig.supabase.url = 'https://abcdproject.supabase.co';
    mockConfig.supabase.anonKey = 'anon-key';
  });

  it('GETs the single policy row with the anon key (no user session involved)', async () => {
    const row = { force_update_enabled: false };
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse([row]));
    await expect(fetchRemotePolicy({ fetchImpl })).resolves.toEqual(row);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toMatch(
      /^https:\/\/abcdproject\.supabase\.co\/rest\/v1\/app_version_policy\?id=eq\.1&select=/
    );
    expect(url).toContain('ios_minimum_version');
    expect(url).toContain('android_minimum_version');
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({ apikey: 'anon-key' });
    // Not a JWT, so it is never sent as a bearer token.
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('sends a publishable key on apikey only', async () => {
    mockConfig.supabase.anonKey = 'sb_publishable_abc123';
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse([]));
    await fetchRemotePolicy({ fetchImpl });
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers.apikey).toBe('sb_publishable_abc123');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('still sends a legacy anon JWT as the bearer token too', async () => {
    const legacy = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig';
    mockConfig.supabase.anonKey = legacy;
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse([]));
    await fetchRemotePolicy({ fetchImpl });
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers).toMatchObject({ apikey: legacy, Authorization: `Bearer ${legacy}` });
  });

  it('an empty table is an explicit "no policy" (null), not an error', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse([]));
    await expect(fetchRemotePolicy({ fetchImpl })).resolves.toBeNull();
  });

  it.each([
    ['network failure', () => Promise.reject(new TypeError('Network request failed')), 'network_error'],
    ['HTTP 500', () => Promise.resolve(jsonResponse({ message: 'boom' }, 500)), 'http_500'],
    ['HTTP 404 (table missing)', () => Promise.resolve(jsonResponse({}, 404)), 'http_404'],
    ['non-array body', () => Promise.resolve(jsonResponse({ id: 1 })), 'unexpected_shape'],
    [
      'invalid JSON',
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('bad');
          },
        } as unknown as Response),
      'invalid_json',
    ],
  ])('%s rejects with code %s', async (_label, impl, code) => {
    const fetchImpl = jest.fn().mockImplementation(impl);
    await expect(fetchRemotePolicy({ fetchImpl })).rejects.toMatchObject({ code });
  });

  it('aborts after the timeout', async () => {
    const fetchImpl = jest.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    await expect(fetchRemotePolicy({ fetchImpl: fetchImpl as never, timeoutMs: 10 })).rejects.toMatchObject({
      code: 'timeout',
    });
  });

  it('refuses to read a policy from a project this build channel must not use', async () => {
    mockIntegrity.mockReturnValue({ ok: false });
    const fetchImpl = jest.fn();
    await expect(fetchRemotePolicy({ fetchImpl })).rejects.toMatchObject({ code: 'environment_mismatch' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('missing Supabase config rejects without a request', async () => {
    mockConfig.supabase.url = '';
    const fetchImpl = jest.fn();
    await expect(fetchRemotePolicy({ fetchImpl })).rejects.toMatchObject({ code: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('policy cache', () => {
  let store: Record<string, string>;

  beforeEach(() => {
    store = {};
    (AsyncStorage.getItem as jest.Mock).mockImplementation(async (k: string) => store[k] ?? null);
    (AsyncStorage.setItem as jest.Mock).mockImplementation(async (k: string, v: string) => {
      store[k] = v;
    });
    (AsyncStorage.removeItem as jest.Mock).mockImplementation(async (k: string) => {
      delete store[k];
    });
  });

  it('round-trips the raw row, keyed by Supabase project', async () => {
    const row = { force_update_enabled: true, ios_minimum_version: '2.0.0' };
    await writeCachedPolicy(row, 1000);
    expect(Object.keys(store)).toEqual(['bounty.appVersionPolicy.v1.abcdproject']);
    await expect(readCachedPolicy(2000)).resolves.toEqual({ raw: row, fetchedAt: 1000 });
  });

  it('caches "no policy" (null) too', async () => {
    await writeCachedPolicy(null, 1000);
    await expect(readCachedPolicy(2000)).resolves.toEqual({ raw: null, fetchedAt: 1000 });
  });

  it('expires after CACHE_MAX_AGE_MS so an old block cannot hold a device forever', async () => {
    await writeCachedPolicy({ force_update_enabled: true }, 0);
    await expect(readCachedPolicy(CACHE_MAX_AGE_MS + 1)).resolves.toBeNull();
  });

  it.each(['not json', '{"raw":{}}', '{"fetchedAt":"yesterday","raw":{}}', 'null'])(
    'ignores a corrupt cache entry %p',
    async value => {
      store['bounty.appVersionPolicy.v1.abcdproject'] = value;
      await expect(readCachedPolicy(1)).resolves.toBeNull();
    }
  );

  it('never throws when storage fails', async () => {
    (AsyncStorage.getItem as jest.Mock).mockRejectedValue(new Error('disk'));
    (AsyncStorage.setItem as jest.Mock).mockRejectedValue(new Error('disk'));
    await expect(readCachedPolicy()).resolves.toBeNull();
    await expect(writeCachedPolicy({})).resolves.toBeUndefined();
    await expect(readLastBlocked()).resolves.toBeNull();
    await expect(writeLastBlocked({ version: '1', build: '1', minimumVersion: '2.0.0', at: 1 })).resolves.toBeUndefined();
  });

  it('stores and clears the last-blocked marker', async () => {
    const marker = { version: '2.2.4', build: '131', minimumVersion: '2.3.0', at: 5 };
    await writeLastBlocked(marker);
    await expect(readLastBlocked()).resolves.toEqual(marker);
    await writeLastBlocked(null);
    await expect(readLastBlocked()).resolves.toBeNull();
  });
});
