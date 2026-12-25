import { clientIp } from './install-attribution.ts';
import { sha256Hex } from './posthog-support-logic.ts';

/**
 * Sign-up throttle for POST /auth/register (#1177). That route creates accounts
 * with the admin API, so GoTrue's own sign-up limits never see it.
 *
 * Generous on purpose: one address can be a whole phone carrier, a campus or an
 * event's Wi-Fi. It stops a loop, not a crowd. The address comes from
 * x-forwarded-for, as everywhere else in these functions, and a determined
 * caller can forge that, so this is not a bot check.
 */
export const REGISTER_LIMIT = { max: 30, windowMs: 60 * 60_000 };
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
 * True when this address has used up its sign-ups for the hour. Fails open: a
 * counter that cannot be read must never be what keeps a new person out.
 * Counts in support_rate_events, the existing service-role-only counter table.
 */
export async function isRegisterThrottled(
  admin: Admin,
  forwardedFor: string | null,
  now: () => number = Date.now,
  random: () => number = Math.random
): Promise<boolean> {
  const ip = clientIp(forwardedFor);
  if (!ip) return false;
  try {
    const table = () => admin.from('support_rate_events');
    const bucket = `signup-ip:${(await sha256Hex(throttleAddress(ip))).slice(0, 32)}`;
    if (random() < 0.05) {
      await table().delete().like('bucket', 'signup-ip:%')
        .lt('created_at', new Date(now() - KEEP_MS).toISOString());
    }
    // Take a place first and count afterwards, so requests sent together all see each other.
    const { data: row, error } = await table().insert({ bucket }).select('id').single();
    if (error || !row) throw new Error(error?.message ?? 'no row');
    const { count, error: countError } = await table()
      .select('id', { count: 'exact', head: true })
      .eq('bucket', bucket)
      .gte('created_at', new Date(now() - REGISTER_LIMIT.windowMs).toISOString());
    if (countError || typeof count !== 'number') throw new Error(countError?.message ?? 'no count');
    if (count <= REGISTER_LIMIT.max) return false;
    // A refused try does not extend the wait.
    await table().delete().eq('id', row.id);
    return true;
  } catch (error) {
    console.error('[auth/register] throttle unavailable, letting the sign-up through', (error as Error)?.message);
    return false;
  }
}
