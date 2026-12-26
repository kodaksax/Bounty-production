/**
 * #1192: a chat message emails only someone a push can't reach, once while the
 * chat stays unread.
 */
import {
  buildFallbackEmail,
  emailsDuringQuietHours,
  fallbackNeedsBounty,
  isEmailFallbackType,
} from '../../supabase/functions/process-notification/email-fallback';
import { messageEmailClaim, messageEmailKey } from '../../supabase/functions/process-notification/message-email';

const CHAT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-26T18:00:00Z');

/** Just enough of the client: one participant row and a count of newer messages. */
function admin(p: {
  lastReadAt?: string | null;
  participant?: null;
  newer?: number;
  participantError?: object;
  countError?: object;
  throws?: boolean;
}) {
  const filters: Record<string, unknown[]> = {};
  return {
    filters,
    from: (table: string) => {
      if (p.throws) throw new Error('offline');
      const seen: unknown[] = (filters[table] = []);
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => (seen.push(['eq', c, v]), q),
        neq: (c: string, v: unknown) => (seen.push(['neq', c, v]), q),
        gt: (c: string, v: unknown) => (
          seen.push(['gt', c, v]),
          Promise.resolve({ count: p.countError ? null : (p.newer ?? 0), error: p.countError ?? null })
        ),
        maybeSingle: () =>
          Promise.resolve({
            data: p.participant === null ? null : { last_read_at: p.lastReadAt ?? null },
            error: p.participantError ?? null,
          }),
      };
      return q;
    },
  };
}
const claim = (a: ReturnType<typeof admin>, over: object = {}) =>
  messageEmailClaim(a, { data: { conversationId: CHAT }, userId: USER, outboxId: 'row-1', now: NOW, ...over });

describe('which types and wording', () => {
  it('puts message on the push-failed path, not the blanket email', () => {
    expect(isEmailFallbackType('message')).toBe(true);
    expect(fallbackNeedsBounty('message')).toBe(false);
  });

  it('still emails a message at night, unlike the other fallback types', () => {
    expect(emailsDuringQuietHours('message')).toBe(true);
    expect(emailsDuringQuietHours('application')).toBe(false);
    expect(emailsDuringQuietHours('application_closure_digest')).toBe(false);
  });

  it("repeats the notice's own title and text", () => {
    const params = { bountyTitle: null, applicantCount: 1, data: {} };
    expect(
      buildFallbackEmail('message', { ...params, notice: { title: 'Message from sam', body: 'On my way' } })
    ).toEqual({ title: 'Message from sam', body: 'On my way' });
    expect(buildFallbackEmail('message', params)).toEqual({ title: 'New message', body: '' });
  });
});

describe('messageEmailKey', () => {
  const key = (lastReadAt: string | null, now = NOW, userId = USER) =>
    messageEmailKey({ conversationId: CHAT, userId, lastReadAt, now });

  it('is the same for every message in one unread stretch', () => {
    expect(key('2026-12-26T17:00:00Z')).toBe(key('2026-12-26T17:00:00+00:00', new Date('2026-12-26T18:59:00Z')));
    expect(key(null)).toBe(key(null, new Date('2026-12-26T23:59:59Z')));
  });

  it('changes once the chat is read, on a new day, and per person', () => {
    expect(key('2026-12-26T17:30:00Z')).not.toBe(key('2026-12-26T17:00:00Z'));
    expect(key(null, new Date('2026-12-27T00:00:01Z'))).not.toBe(key(null));
    expect(key(null, NOW, 'someone-else')).not.toBe(key(null));
  });
});

describe('messageEmailClaim', () => {
  it('claims the unread stretch when something newer than their last read is waiting', async () => {
    const a = admin({ lastReadAt: '2026-12-26T17:00:00Z', newer: 3 });
    expect(await claim(a)).toEqual({
      key: messageEmailKey({ conversationId: CHAT, userId: USER, lastReadAt: '2026-12-26T17:00:00Z', now: NOW }),
    });
    // Their own messages are not news to them.
    expect(a.filters.messages).toContainEqual(['neq', 'sender_id', USER]);
    expect(a.filters.messages).toContainEqual(['gt', 'created_at', '2026-12-26T17:00:00Z']);
  });

  it('says nothing when the chat has been read since', async () => {
    expect(await claim(admin({ lastReadAt: '2026-12-26T17:59:59Z', newer: 0 }))).toBe('already_read');
  });

  it('emails someone who has never opened the chat', async () => {
    const result = await claim(admin({ lastReadAt: null }));
    expect(result).toEqual({ key: expect.stringContaining(':never:') });
  });

  it.each([
    ['the read marker cannot be looked up', { participantError: { code: '57014' } }],
    ['the lookup throws', { throws: true }],
  ])('emails anyway, once per outbox row, when %s', async (_name, state) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await claim(admin(state))).toEqual({ key: `outbox:row-1:${USER}` });
  });

  it('emails when the newer messages cannot be counted', async () => {
    const result = await claim(admin({ lastReadAt: '2026-12-26T17:00:00Z', countError: { code: 'x' } }));
    expect(result).toEqual({ key: expect.stringContaining(`message:${CHAT}`) });
  });

  it('keys an old row with no conversation by the row', async () => {
    expect(await claim(admin({}), { data: {} })).toEqual({ key: `outbox:row-1:${USER}` });
  });
});
