/**
 * Resend 429s on notification bursts (2026-12-21 17:09, 20:58, 22:59 UTC:
 * most nearby-bounty emails refused, logged as notification_failed "Email
 * provider outcome unknown"). A refused request was not taken, so it is sent
 * again after the wait Resend asks for. Anything else is returned untouched.
 */
import * as fs from 'fs';
import * as path from 'path';

import { retryAfterMs, withRateLimitRetry } from '../../supabase/functions/_shared/rate-limit-retry';

type FakeResponse = { status: number; headers: { get(name: string): string | null } };
const res = (status: number, retryAfter?: string): FakeResponse => ({
  status,
  headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null) },
});

function sequence(...responses: FakeResponse[]) {
  const send = jest.fn(async () => responses.shift() ?? res(500));
  return send;
}

describe('withRateLimitRetry', () => {
  it('sends once when the first answer is not a 429', async () => {
    const sleep = jest.fn(async () => {});
    const send = sequence(res(200));
    expect((await withRateLimitRetry(send, { sleep })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never retries a real failure (400, 422, 500)', async () => {
    for (const status of [400, 422, 500]) {
      const sleep = jest.fn(async () => {});
      const send = sequence(res(status));
      expect((await withRateLimitRetry(send, { sleep })).status).toBe(status);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('retries a 429 after the wait the provider asks for, and returns the success', async () => {
    const sleep = jest.fn(async () => {});
    const send = sequence(res(429, '1'), res(200));
    expect((await withRateLimitRetry(send, { sleep })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('caps the wait so the caller timeout still holds', async () => {
    const sleep = jest.fn(async () => {});
    const send = sequence(res(429, '60'), res(200));
    await withRateLimitRetry(send, { sleep, maxWaitMs: 3000 });
    expect(sleep).toHaveBeenCalledWith(3000);
  });

  it('backs off without a hint, and gives up after the retry budget with the last 429', async () => {
    const sleep = jest.fn(async () => {});
    const send = sequence(res(429), res(429), res(429), res(200));
    const out = await withRateLimitRetry(send, { sleep, retries: 2, maxWaitMs: 3000 });
    expect(out.status).toBe(429);
    expect(send).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    for (const [ms] of sleep.mock.calls as unknown as [number][]) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(3000);
    }
  });
});

describe('withRateLimitRetry: a 429 that is a quota, not a rate limit', () => {
  // Resend answers 429 for an exhausted daily or monthly quota too. No wait
  // clears that, so the first answer goes straight back to the caller.
  type BodyResponse = FakeResponse & {
    body: { cancel: jest.Mock };
    clone: () => { text(): Promise<string> };
    text: () => Promise<string>;
  };
  const withBody = (status: number, text: string): BodyResponse => {
    const base = res(status);
    return {
      ...base,
      body: { cancel: jest.fn(async () => {}) },
      clone: () => ({ text: async () => text }),
      text: async () => text,
    };
  };

  it.each(['daily_quota_exceeded', 'monthly_quota_exceeded'])('does not retry %s', async (name) => {
    const sleep = jest.fn(async () => {});
    const quota = withBody(429, JSON.stringify({ name, message: 'You have reached your quota.', statusCode: 429 }));
    const send = jest.fn(async () => quota);
    const out = await withRateLimitRetry(send, { sleep });
    expect(out).toBe(quota);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    // The caller still gets to log what Resend said.
    expect(quota.body.cancel).not.toHaveBeenCalled();
    expect(await out.text()).toContain(name);
  });

  it('still retries a rate_limit_exceeded 429', async () => {
    const sleep = jest.fn(async () => {});
    const limited = withBody(429, JSON.stringify({ name: 'rate_limit_exceeded', statusCode: 429 }));
    const send = jest.fn<Promise<FakeResponse>, []>()
      .mockResolvedValueOnce(limited)
      .mockResolvedValueOnce(res(200));
    expect((await withRateLimitRetry(send, { sleep })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('retries a 429 whose body cannot be read', async () => {
    const sleep = jest.fn(async () => {});
    const unreadable: FakeResponse & { clone: () => never } = {
      ...res(429),
      clone: () => {
        throw new Error('body already used');
      },
    };
    const send = jest.fn<Promise<FakeResponse>, []>()
      .mockResolvedValueOnce(unreadable)
      .mockResolvedValueOnce(res(200));
    expect((await withRateLimitRetry(send, { sleep })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('withRateLimitRetry: frees the refused response before it retries', () => {
  it('cancels the body of each refused response it replaces, not the one it returns', async () => {
    const sleep = jest.fn(async () => {});
    const make = (status: number) => ({
      ...res(status),
      body: { cancel: jest.fn(async () => {}) },
      clone: () => ({ text: async () => '{"name":"rate_limit_exceeded"}' }),
    });
    const first = make(429);
    const second = make(429);
    const third = make(429);
    const queue = [first, second, third];
    const send = jest.fn(async () => queue.shift()!);
    const out = await withRateLimitRetry(send, { sleep, retries: 2 });
    expect(out).toBe(third);
    expect(first.body.cancel).toHaveBeenCalledTimes(1);
    expect(second.body.cancel).toHaveBeenCalledTimes(1);
    // The last 429 goes back to the caller, who reads it.
    expect(third.body.cancel).not.toHaveBeenCalled();
  });

  it('a body that will not cancel does not stop the retry', async () => {
    const sleep = jest.fn(async () => {});
    const stuck = {
      ...res(429),
      body: {
        cancel: jest.fn(async () => {
          throw new Error('locked');
        }),
      },
    };
    const send = jest.fn<Promise<FakeResponse>, []>()
      .mockResolvedValueOnce(stuck)
      .mockResolvedValueOnce(res(200));
    expect((await withRateLimitRetry(send, { sleep })).status).toBe(200);
    expect(stuck.body.cancel).toHaveBeenCalledTimes(1);
  });
});

describe('retryAfterMs', () => {
  it('reads seconds, an HTTP date, or nothing', () => {
    expect(retryAfterMs(res(429, '2'))).toBe(2000);
    expect(retryAfterMs(res(429, '0.5'))).toBe(500);
    expect(retryAfterMs(res(429))).toBeNull();
    expect(retryAfterMs(res(429, 'soon'))).toBeNull();
    const inTwo = new Date(Date.now() + 2000).toUTCString();
    const ms = retryAfterMs(res(429, inTwo));
    expect(ms).not.toBeNull();
    expect(ms!).toBeLessThanOrEqual(2000);
  });
});

describe('every Resend send in the notification and sign-in emails goes through it', () => {
  const ROOT = path.join(__dirname, '../..');
  const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

  it.each(['supabase/functions/send-notification-email/index.ts', 'supabase/functions/send-auth-email/index.ts'])(
    '%s',
    (file) => {
      const src = read(file);
      expect(src).toContain("from '../_shared/rate-limit-retry.ts'");
      const sends = src.match(/fetch\('https:\/\/api\.resend\.com\/emails'/g) ?? [];
      const wrapped = src.match(/withRateLimitRetry\(\(\) => fetch\('https:\/\/api\.resend\.com\/emails'/g) ?? [];
      expect(sends.length).toBeGreaterThan(0);
      expect(wrapped.length).toBe(sends.length);
    }
  );

  it('the sign-in hook retries once and briefly (Auth hook timeout)', () => {
    expect(read('supabase/functions/send-auth-email/index.ts')).toMatch(/retries: 1, maxWaitMs: 1000/);
  });
});
