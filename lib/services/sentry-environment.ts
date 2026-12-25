/**
 * Which environment Sentry should file an event under (#1179).
 *
 * It used to be EXPO_PUBLIC_ENVIRONMENT, falling back to NODE_ENV: whatever
 * the EAS build profile declared. The preview profile resolves the production
 * EAS environment, so a preview build on an emulator, whose Supabase URL was
 * the literal "${STAGING_SUPABASE_URL}", reported as "production". That made
 * Sentry's production view mostly preview and emulator noise.
 *
 * Now a release bundle says what it actually talks to:
 * - the production project on the production update channel: "production";
 * - the production project on any other channel (beta, preview): "preview";
 * - another Supabase project (staging): "staging";
 * - no URL, or an unresolved "${…}" placeholder: "unconfigured";
 * - any other host: the declared environment, as before.
 * Development bundles are unchanged.
 */
export const PRODUCTION_SUPABASE_REF = 'xwlwqzzphmmhghiqvkeu';

export function resolveReportedEnvironment(input: {
  nodeEnv?: string | null;
  declared?: string | null;
  supabaseUrl?: string | null;
  channel?: string | null;
}): string {
  const nodeEnv = input.nodeEnv || 'development';
  const declared = (input.declared ?? '').trim();
  if (nodeEnv !== 'production') return declared || nodeEnv;

  const url = (input.supabaseUrl ?? '').trim();
  if (!url || url.includes('${')) return 'unconfigured';
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'unconfigured';
  }

  if (host === `${PRODUCTION_SUPABASE_REF}.supabase.co`) {
    const channel = (input.channel ?? '').trim();
    return channel && channel !== 'production' ? 'preview' : 'production';
  }
  if (host.endsWith('.supabase.co')) return 'staging';
  return declared || nodeEnv;
}
