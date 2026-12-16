/**
 * Resend answers 429 when asked too fast. Each one used to count as a failed
 * email, so a notice to several people lost whichever came too quickly (#1194).
 */
import fs from 'fs';
import path from 'path';
import { eachOf, fetchWhenAllowed, waitBeforeRetry } from '../../supabase/functions/_shared/rate-limited-send';

const answer = (status: number, retryAfter: string | null = null) =>
  ({ status, ok: status < 300, headers: { get: () => retryAfter }, text: async () => '' }) as unknown as Response;

function provider(...statuses: [number, string?][]) {
  const waits: number[] = [];
  const fetcher = jest.fn(async () => {
    const [status, retryAfter] = statuses.shift() ?? [200];
    return answer(status, retryAfter ?? null);
  });
  const send = () =>
    fetchWhenAllowed('https://provider.invalid', { method: 'POST' }, {
      fetcher: fetcher as unknown as typeof fetch,
      sleep: async (ms) => { waits.push(ms); },
      jitter: () => 0,
    });
  return { send, fetcher, waits };
}

describe('fetchWhenAllowed', () => {
  it('waits as long as it was asked to, then sends', async () => {
    const p = provider([429, '2'], [429], [200]);
    expect((await p.send()).status).toBe(200);
    expect(p.waits).toEqual([2_000, 2_000]); // told 2 s, then the second try's own wait
  });

  it('asks again only for 429: a 500 or a timeout may already have sent the email', async () => {
    const p = provider([500], [200]);
    expect((await p.send()).status).toBe(500);
    expect(p.fetcher).toHaveBeenCalledTimes(1);
    const lost = jest.fn().mockRejectedValue(new Error('timed out'));
    await expect(fetchWhenAllowed('https://provider.invalid', {}, { fetcher: lost })).rejects.toThrow('timed out');
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('gives up in the end and returns the refusal', async () => {
    const p = provider(...Array.from({ length: 9 }, () => [429] as [number]));
    expect((await p.send()).status).toBe(429);
    expect(p.fetcher).toHaveBeenCalledTimes(5);
  });

  it('never waits long on a strange answer', () => {
    expect(waitBeforeRetry('3600', 1)).toBe(5_000);
    expect(waitBeforeRetry('soon', 3)).toBe(3_000);
    expect(waitBeforeRetry('-1', 2)).toBe(2_000);
  });
});

describe('eachOf', () => {
  it('reaches everyone, a few at a time', async () => {
    const reached: number[] = [];
    let inHand = 0;
    let most = 0;
    await eachOf(Array.from({ length: 20 }, (_, i) => i), 4, async (i) => {
      most = Math.max(most, ++inHand);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reached.push(i);
      inHand--;
    });
    expect(reached.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(most).toBe(4);
    await eachOf([], 4, async () => { throw new Error('nobody to reach'); });
  });
});

it('every Resend call in the email function waits its turn', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../supabase/functions/send-notification-email/index.ts'), 'utf8');
  expect(source.match(/fetchWhenAllowed\('https:\/\/api\.resend\.com\/emails'/g)).toHaveLength(2);
  expect(source).not.toMatch(/[^A-Za-z]fetch\('https:\/\/api\.resend\.com/);
  expect(source).not.toContain('Promise.all(targetIds');
});
