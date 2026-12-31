import { clientIp } from './install-attribution.ts';
import { sha256Hex } from './posthog-support-logic.ts';

/**
 * Sign-up throttle for POST /auth/register (#1177). That route creates accounts
 * with the admin API, so GoTrue's own sign-up limits never see it.
 *
 * The connection limit is generous on purpose: one address can be a whole phone
 * carrier, a campus or an event's Wi-Fi. It stops a loop, not a crowd. The
 * device limit is tighter, because an install is one person retrying a form.
 * Both values come from the caller (x-forwarded-for, and an id the app sends
 * and older builds don't), so this is not a bot check.
 */
export const REGISTER_LIMIT = { max: 30, windowMs: 60 * 60_000 };
export const REGISTER_DEVICE_LIMIT = { max: 10, windowMs: 60 * 60_000 };
const KEEP_MS = 24 * 60 * 60_000;

// deno-lint-ignore no-explicit-any
type Admin = any;

/** An IPv6 connection owns its whole /64, so the /64 is what gets counted. */
export function throttleAddress(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(zeros).fill('0'), ...right]
    .slice(0, 4)
    .map((part) => part.replace(/^0+(?=.)/, ''))
    .join(':');
}

/**
 * Which limit this sign-up is over, or null when it may go ahead. Fails open: a
 * counter that cannot be read must never be what keeps a new person out.
 * Counts in support_rate_events, the existing service-role-only counter table.
 */
export async function registerThrottledBy(
  admin: Admin,
  forwardedFor: string | null,
  deviceId: unknown,
  now: () => number = Date.now,
  random: () => number = Math.random
): Promise<'device' | 'connection' | null> {
  const ip = clientIp(forwardedFor);
  const device = typeof deviceId === 'string' ? deviceId.trim().slice(0, 128) : '';
  // Device first, so one device in a loop stops before it uses up the
  // allowance of everyone else on its connection.
  const checks = [
    { by: 'device' as const, prefix: 'signup-device:', key: device, limit: REGISTER_DEVICE_LIMIT },
    { by: 'connection' as const, prefix: 'signup-ip:', key: ip ? throttleAddress(ip) : '', limit: REGISTER_LIMIT },
  ].filter((check) => check.key);
  try {
    const table = () => admin.from('support_rate_events');
    const taken: unknown[] = [];
    for (const { by, prefix, key, limit } of checks) {
      const bucket = `${prefix}${(await sha256Hex(key)).slice(0, 32)}`;
      if (random() < 0.05) {
        await table().delete().like('bucket', `${prefix}%`)
          .lt('created_at', new Date(now() - KEEP_MS).toISOString());
      }
      // Take a place first and count afterwards, so requests sent together all see each other.
      const { data: row, error } = await table().insert({ bucket }).select('id').single();
      if (error || !row) throw new Error(error?.message ?? 'no row');
      taken.push(row.id);
      const { count, error: countError } = await table()
        .select('id', { count: 'exact', head: true })
        .eq('bucket', bucket)
        .gte('created_at', new Date(now() - limit.windowMs).toISOString());
      if (countError || typeof count !== 'number') throw new Error(countError?.message ?? 'no count');
      if (count > limit.max) {
        // A refused try does not extend the wait, on either limit.
        for (const id of taken) await table().delete().eq('id', id);
        return by;
      }
    }
    return null;
  } catch (error) {
    console.error('[auth/register] throttle unavailable, letting the sign-up through', (error as Error)?.message);
    return null;
  }
}
