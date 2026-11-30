/**
 * FINANCIAL_API_BASE_URL (wallet + payments Edge Functions) must be on the
 * SAME Supabase project as the auth client. The access token sent to these
 * functions is issued by the auth project, so functions on any other project
 * answer 401 to every top-up and release.
 *
 * Regression: a dev client that kept a manifest from an earlier `start:prod`
 * session had Constants.expoConfig.extra pointing at production while the
 * bundle's env (which the auth client reads first) pointed at staging. This
 * module used to prefer `extra`, so staging tokens went to production's
 * wallet function ("Authorization error releasing funds" / "Authentication
 * required" on Add Money).
 */

const STAGING = 'https://gwumwpoomwvkjyibdmpj.supabase.co';
const PROD = 'https://xwlwqzzphmmhghiqvkeu.supabase.co';
const DEV = 'https://ajsbkocnixpwbrjokvnq.supabase.co';

function load(opts: { authUrl: string; extra?: Record<string, string>; envFunctionsUrl?: string }) {
  let mod: typeof import('../../../lib/config/api') | undefined;
  const prevEnv = process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL;
  if (opts.envFunctionsUrl === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL;
  else process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL = opts.envFunctionsUrl;
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    jest.isolateModules(() => {
      jest.doMock('expo-constants', () => ({
        __esModule: true,
        default: { expoConfig: { extra: opts.extra ?? {} } },
      }));
      jest.doMock('../../../lib/config', () => ({
        __esModule: true,
        config: { supabase: { url: opts.authUrl, anonKey: 'anon' } },
        default: { supabase: { url: opts.authUrl, anonKey: 'anon' } },
      }));
      mod = require('../../../lib/config/api');
    });
  } finally {
    if (prevEnv === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL;
    else process.env.EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL = prevEnv;
    log.mockRestore();
  }
  return { api: mod!, warn };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('FINANCIAL_API_BASE_URL follows the auth project', () => {
  it('derives the functions URL from the auth URL', () => {
    const { api } = load({ authUrl: STAGING });
    expect(api.FINANCIAL_API_BASE_URL).toBe(`${STAGING}/functions/v1`);
  });

  it('ignores a stale manifest (extra) pointing at another project — the 401 regression', () => {
    const { api } = load({
      authUrl: STAGING,
      extra: {
        EXPO_PUBLIC_SUPABASE_URL: PROD,
        EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL: `${PROD}/functions/v1`,
      },
    });
    expect(api.FINANCIAL_API_BASE_URL).toBe(`${STAGING}/functions/v1`);
    expect(api.FINANCIAL_API_BASE_URL).not.toContain('xwlwqzzphmmhghiqvkeu');
  });

  it('ignores an explicit functions URL on another project, and warns in dev', () => {
    const { api, warn } = load({ authUrl: STAGING, envFunctionsUrl: `${DEV}/functions/v1` });
    expect(api.FINANCIAL_API_BASE_URL).toBe(`${STAGING}/functions/v1`);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('is not on the auth project'));
  });

  it('honours an explicit functions URL on the auth project', () => {
    const { api } = load({ authUrl: STAGING, envFunctionsUrl: `"${STAGING}/functions/v1/"` });
    expect(api.FINANCIAL_API_BASE_URL).toBe(`${STAGING}/functions/v1`);
  });

  it('uses the same base for the general API URL', () => {
    const { api } = load({ authUrl: STAGING, extra: { EXPO_PUBLIC_SUPABASE_FUNCTIONS_URL: `${PROD}/functions/v1` } });
    expect(api.API_BASE_URL).toBe(`${STAGING}/functions/v1`);
  });

  it('falls back to extra only when the auth URL is missing', () => {
    const { api } = load({ authUrl: '', extra: { EXPO_PUBLIC_SUPABASE_URL: STAGING } });
    expect(api.FINANCIAL_API_BASE_URL).toBe(`${STAGING}/functions/v1`);
  });
});
