/**
 * lib/config.ts Supabase resolution.
 *
 * Regression: a dev=false bundle read the Supabase URL with a computed
 * process.env[key] lookup (never inlined by babel-preset-expo), fell through to
 * Constants.expoConfig.extra, got a non-URL string and createClient threw
 * "Invalid supabaseUrl: Must be a valid HTTP or HTTPS URL."
 */
import * as fs from 'fs';
import * as path from 'path';

const ENV_KEYS = [
  'EXPO_PUBLIC_SUPABASE_URL',
  'SUPABASE_URL',
  'EXPO_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_ANON_KEY',
] as const;

function loadConfig(env: Partial<Record<(typeof ENV_KEYS)[number], string>>, extra: Record<string, unknown> = {}) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  Object.assign(process.env, env);
  let mod: typeof import('../../../lib/config');
  jest.isolateModules(() => {
    jest.doMock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra } } }));
    mod = require('../../../lib/config');
  });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  return mod!;
}

const DEV_URL = 'https://ajsbkocnixpwbrjokvnq.supabase.co';
const PROD_URL = 'https://xwlwqzzphmmhghiqvkeu.supabase.co';

describe('Supabase config resolution', () => {
  it('prefers EXPO_PUBLIC_SUPABASE_URL over extra', () => {
    const { config, configDiagnostics } = loadConfig(
      { EXPO_PUBLIC_SUPABASE_URL: DEV_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon' },
      { EXPO_PUBLIC_SUPABASE_URL: PROD_URL }
    );
    expect(config.supabase.url).toBe(DEV_URL);
    expect(configDiagnostics.supabaseUrlSource).toBe('EXPO_PUBLIC');
  });

  it('falls back to extra when env is unset', () => {
    const { config, configDiagnostics } = loadConfig({}, { EXPO_PUBLIC_SUPABASE_URL: PROD_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon' });
    expect(config.supabase.url).toBe(PROD_URL);
    expect(configDiagnostics.supabaseUrlSource).toBe('EXTRA');
  });

  it('skips an unresolved ${...} placeholder and uses the next source', () => {
    const { config, configDiagnostics } = loadConfig(
      { EXPO_PUBLIC_SUPABASE_URL: '${STAGING_SUPABASE_URL}' },
      { EXPO_PUBLIC_SUPABASE_URL: DEV_URL }
    );
    expect(config.supabase.url).toBe(DEV_URL);
    expect(configDiagnostics.supabaseUrlSource).toBe('EXTRA');
  });

  it('skips a value without http(s):// and records the rejected source by name only', () => {
    const { config, configDiagnostics } = loadConfig(
      { EXPO_PUBLIC_SUPABASE_URL: DEV_URL },
      {}
    );
    expect(config.supabase.url).toBe(DEV_URL);

    const bad = loadConfig({ EXPO_PUBLIC_SUPABASE_URL: 'ajsbkocnixpwbrjokvnq.supabase.co' }, { EXPO_PUBLIC_SUPABASE_URL: DEV_URL });
    expect(bad.config.supabase.url).toBe(DEV_URL);
    expect(bad.configDiagnostics.supabaseRejectedSources).toEqual(['url:EXPO_PUBLIC']);
    expect(configDiagnostics.supabaseRejectedSources).toEqual([]);
  });

  it('resolves to empty (stub client) when every source is unusable', () => {
    const { config } = loadConfig({ EXPO_PUBLIC_SUPABASE_URL: 'not a url' }, { EXPO_PUBLIC_SUPABASE_URL: '${X}' });
    expect(config.supabase.url).toBe('');
  });

  it('reads the Supabase vars with static process.env access so Metro can inline them', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../lib/config.ts'), 'utf8');
    expect(src).toContain('process.env.EXPO_PUBLIC_SUPABASE_URL');
    expect(src).toContain('process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY');
    expect(src).not.toMatch(/resolveWithFallback\(\s*'EXPO_PUBLIC_SUPABASE_(URL|ANON_KEY)'/);
  });
});
