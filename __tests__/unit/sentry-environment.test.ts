/**
 * #1179: Sentry's "production" was mostly preview and emulator noise. The top
 * issue came from release 1.0.2 on channel "beta" whose Supabase URL was the
 * literal "${STAGING_SUPABASE_URL}", filed as production because the preview
 * profile declared it. A release bundle now reports what it talks to.
 */
import { PRODUCTION_SUPABASE_REF, resolveReportedEnvironment } from '../../lib/services/sentry-environment';

const PROD_URL = `https://${PRODUCTION_SUPABASE_REF}.supabase.co`;
const release = (over: Partial<Parameters<typeof resolveReportedEnvironment>[0]>) =>
  resolveReportedEnvironment({ nodeEnv: 'production', declared: 'production', supabaseUrl: PROD_URL, channel: 'production', ...over });

it('the store build on the production channel is production', () => {
  expect(release({})).toBe('production');
});

it("the issue's event: beta channel, unresolved staging URL, declared production -> unconfigured", () => {
  expect(release({ channel: 'beta', supabaseUrl: '${STAGING_SUPABASE_URL}' })).toBe('unconfigured');
});

it('no URL at all is unconfigured, not production', () => {
  expect(release({ supabaseUrl: undefined })).toBe('unconfigured');
  expect(release({ supabaseUrl: 'not a url' })).toBe('unconfigured');
});

it('the production backend on another channel is preview', () => {
  expect(release({ channel: 'beta' })).toBe('preview');
  expect(release({ channel: 'preview' })).toBe('preview');
});

it('an embedded or Expo Go launch with no channel on the production backend stays production', () => {
  expect(release({ channel: null })).toBe('production');
});

it('another Supabase project is staging, whatever the profile declared', () => {
  expect(release({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', declared: 'production' })).toBe('staging');
  expect(release({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', channel: 'staging', declared: 'staging' })).toBe('staging');
});

it('an unknown host keeps the declared environment, as before', () => {
  expect(release({ supabaseUrl: 'https://api.example.test', declared: 'production' })).toBe('production');
  expect(release({ supabaseUrl: 'http://localhost:54321', declared: 'development' })).toBe('development');
});

it('development bundles are unchanged', () => {
  expect(resolveReportedEnvironment({ nodeEnv: 'development', declared: undefined, supabaseUrl: PROD_URL })).toBe('development');
  expect(resolveReportedEnvironment({ nodeEnv: 'development', declared: 'staging', supabaseUrl: PROD_URL })).toBe('staging');
  expect(resolveReportedEnvironment({ nodeEnv: 'test', declared: '', supabaseUrl: '' })).toBe('test');
});
