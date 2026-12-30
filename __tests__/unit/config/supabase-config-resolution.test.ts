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
  'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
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
    expect(src).toContain('process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
    expect(src).not.toMatch(/resolveWithFallback\(\s*'EXPO_PUBLIC_SUPABASE_(URL|ANON_KEY)'/);
  });
});

describe('Supabase client key: publishable first, legacy anon second', () => {
  const LEGACY = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig';
  const PUB = 'sb_publishable_test123';

  it('prefers the publishable key over the legacy anon key from every source', () => {
    const { config, configDiagnostics } = loadConfig(
      { EXPO_PUBLIC_SUPABASE_URL: DEV_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY: LEGACY },
      { EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PUB }
    );
    expect(config.supabase.anonKey).toBe(PUB);
    expect(configDiagnostics.supabaseKeyKind).toBe('publishable');
  });

  it('falls back to the legacy anon key when no publishable key is set', () => {
    const { config, configDiagnostics } = loadConfig({
      EXPO_PUBLIC_SUPABASE_URL: DEV_URL,
      EXPO_PUBLIC_SUPABASE_ANON_KEY: LEGACY,
    });
    expect(config.supabase.anonKey).toBe(LEGACY);
    expect(configDiagnostics.supabaseKeyKind).toBe('legacy_anon');
  });

  it('skips an unresolved ${...} publishable placeholder', () => {
    const { config } = loadConfig({
      EXPO_PUBLIC_SUPABASE_URL: DEV_URL,
      EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '${PROD_SUPABASE_PUBLISHABLE_KEY}',
      EXPO_PUBLIC_SUPABASE_ANON_KEY: LEGACY,
    });
    expect(config.supabase.anonKey).toBe(LEGACY);
  });

  it('readSupabaseClientKey follows the same order at call time', () => {
    const mod = loadConfig({});
    const saved = { p: process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY, a: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY };
    try {
      process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = LEGACY;
      delete process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      expect(mod.readSupabaseClientKey()).toBe(LEGACY);
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = PUB;
      expect(mod.readSupabaseClientKey()).toBe(PUB);
    } finally {
      if (saved.p === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      else process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = saved.p;
      if (saved.a === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = saved.a;
    }
  });

  it('only a legacy JWT key goes on the bearer header', () => {
    const { supabaseKeyOnlyHeaders } = loadConfig({});
    expect(supabaseKeyOnlyHeaders(PUB)).toEqual({ apikey: PUB });
    expect(supabaseKeyOnlyHeaders(LEGACY)).toEqual({ apikey: LEGACY, Authorization: `Bearer ${LEGACY}` });
    expect(supabaseKeyOnlyHeaders('')).toEqual({});
  });
});
