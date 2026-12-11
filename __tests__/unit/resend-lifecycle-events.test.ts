/**
 * The two Resend events behind the "Senior guide · Welcome series": the requests
 * actually made, with Resend and the database faked.
 */
import fs from 'fs';
import path from 'path';
import {
  firstNameFrom,
  handleLifecycleRequest,
  isFirstBounty,
  sendBountyPosted,
  sendSignedUp,
} from '../../supabase/functions/_shared/resend-events';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const BOUNTY_ID = '22222222-2222-4222-8222-222222222222';
const EMAIL = 'pat@example.com';

/** Fake Resend: answers with the queued statuses, then 200. */
function resend(...statuses: number[]) {
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: any }> = [];
  const deps = {
    apiKey: 're_test',
    sleep: async () => {},
    fetch: async (url: string, init: RequestInit) => {
      calls.push({
        method: init.method as string,
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string),
      });
      const status = statuses.shift() ?? 200;
      return { status, ok: status < 300 } as Response;
    },
  };
  return { calls, deps };
}

function database(user: Record<string, unknown> | null, profile: Record<string, unknown> | null = null) {
  return {
    auth: { admin: { getUserById: async () => ({ data: { user }, error: null }) } },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: profile }) }) }) }),
  };
}

describe('user.signed_up', () => {
  it('creates the contact with first_name, then sends the event once-keyed', async () => {
    const { calls, deps } = resend(404, 201, 202);
    const client = database({ email: EMAIL, user_metadata: { full_name: 'Pat Doe' } });

    const result = await handleLifecycleRequest(client, deps, {
      action: 'signed_up',
      userId: USER_ID,
      role: 'poster',
      source: 'web',
    });

    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['PATCH', 'https://api.resend.com/contacts/pat%40example.com'],
      ['POST', 'https://api.resend.com/contacts'],
      ['POST', 'https://api.resend.com/events/send'],
    ]);
    expect(calls[0].body).toEqual({ first_name: 'Pat' });
    expect(calls[1].body).toEqual({ email: EMAIL, first_name: 'Pat' });
    expect(calls[2].body).toEqual({
      event: 'user.signed_up',
      email: EMAIL,
      payload: { role: 'poster', source: 'web' },
    });
    expect(calls[2].headers['Idempotency-Key']).toBe(`user-signed-up/${USER_ID}`);
    expect(calls[2].headers.Authorization).toBe('Bearer re_test');
  });

  it('only updates a contact that already exists', async () => {
    const { calls, deps } = resend(200, 202);
    await sendSignedUp(deps, { userId: USER_ID, email: EMAIL, firstName: 'Pat', role: 'hunter', source: 'app' });
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'POST']);
    expect(calls[1].body.payload).toEqual({ role: 'hunter', source: 'app' });
  });

  it('sends the event alone when there is no real name', async () => {
    const { calls, deps } = resend(202);
    const client = database({ email: EMAIL, user_metadata: {} }, { display_name: 'pat_92' });
    await handleLifecycleRequest(client, deps, { action: 'signed_up', userId: USER_ID, role: 'poster' });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.payload).toEqual({ role: 'poster', source: 'app' });
  });

  it('still sends the event when the contact write fails', async () => {
    const { calls, deps } = resend(422, 202);
    await expect(
      sendSignedUp(deps, { userId: USER_ID, email: EMAIL, firstName: 'Pat', role: 'poster', source: 'app' })
    ).resolves.toBe(true);
    expect(calls[calls.length - 1].url).toBe('https://api.resend.com/events/send');
  });

  it('retries a rate limit with the same key, and never throws when Resend is down', async () => {
    const limited = resend(429, 202);
    await sendSignedUp(limited.deps, { userId: USER_ID, email: EMAIL, firstName: null, role: 'poster', source: 'app' });
    expect(limited.calls.map((c) => c.headers['Idempotency-Key'])).toEqual([
      `user-signed-up/${USER_ID}`,
      `user-signed-up/${USER_ID}`,
    ]);

    const down = { apiKey: 're_test', sleep: async () => {}, fetch: async () => Promise.reject(new Error('offline')) };
    await expect(
      sendSignedUp(down, { userId: USER_ID, email: EMAIL, firstName: 'Pat', role: 'poster', source: 'app' })
    ).resolves.toBe(false);
  });

  it('a name added later updates the contact and sends no event', async () => {
    const { calls, deps } = resend(200);
    const client = database({ email: EMAIL, user_metadata: {} }, { display_name: 'Patricia Doe' });
    await handleLifecycleRequest(client, deps, { action: 'name_changed', userId: USER_ID });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { first_name: 'Patricia' } });
  });

  it('rejects a role the automation does not know', async () => {
    const { calls, deps } = resend();
    const result = await handleLifecycleRequest(database({ email: EMAIL }), deps, {
      action: 'signed_up',
      userId: USER_ID,
      role: 'both',
    });
    expect(result.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('takes a name, not a username or address, as the first name', () => {
    expect(firstNameFrom('', 'Mary Ann Smith')).toBe('Mary');
    expect(firstNameFrom('lee093', 'José')).toBe('José');
    expect(firstNameFrom('user_unknown', 'a@b.co', null)).toBeNull();
  });
});

describe('bounty.posted', () => {
  it('sends bounty_id and is_first', async () => {
    const { calls, deps } = resend(202);
    await sendBountyPosted(deps, { email: EMAIL, bountyId: BOUNTY_ID, isFirst: true });
    expect(calls[0].url).toBe('https://api.resend.com/events/send');
    expect(calls[0].body).toEqual({
      event: 'bounty.posted',
      email: EMAIL,
      payload: { bounty_id: BOUNTY_ID, is_first: true },
    });
    expect(calls[0].headers['Idempotency-Key']).toBe(`bounty-posted-event/${BOUNTY_ID}`);
  });

  it('is_first counts the poster’s other bounties', async () => {
    const filters: unknown[][] = [];
    const facts = (count: number | null, error: unknown = null) => {
      const query: any = {
        select: () => query,
        eq: (...args: unknown[]) => (filters.push(['eq', ...args]), query),
        neq: async (...args: unknown[]) => (filters.push(['neq', ...args]), { count, error }),
      };
      return { from: () => query };
    };
    await expect(isFirstBounty(facts(0), USER_ID, BOUNTY_ID)).resolves.toBe(true);
    expect(filters).toEqual([
      ['eq', 'user_id', USER_ID],
      ['eq', 'metric', 'bounties_posted'],
      ['neq', 'source_id', BOUNTY_ID],
    ]);
    await expect(isFirstBounty(facts(2), USER_ID, BOUNTY_ID)).resolves.toBe(false);
    await expect(isFirstBounty(facts(null, { code: '42501' }), USER_ID, BOUNTY_ID)).resolves.toBe(false);
  });

  it('is sent by send-notification-email for the bounty_posted email only', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../supabase/functions/send-notification-email/index.ts'),
      'utf8'
    );
    expect(source).toContain("type === 'bounty_posted' && data.adminAlert !== true ? str(data.bountyId) : ''");
    expect(source).toContain('sendBountyPosted({ apiKey }, { email, bountyId: postedBountyId, isFirst })');
    expect(source).toContain('await Promise.all(postedEvents)');
  });
});
