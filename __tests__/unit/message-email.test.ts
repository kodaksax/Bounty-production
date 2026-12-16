/**
 * Emails about chat messages (#1192): only for people a push can't reach, one
 * for everything unread in a chat, never one per message.
 *
 * The database here is a small in-memory stand-in for the three tables the
 * module reads and writes, so the rules run against real filtering instead of
 * canned answers.
 */
import {
  buildMessageEmail,
  countUnread,
  isNotDueYet,
  isWaitingMessageEmail,
  MESSAGE_EMAIL_GAP_MS,
  MESSAGE_EMAIL_WAIT_MS,
  nextMessageEmailAt,
  queueMessageEmail,
  quietMinutesLeft,
  sendWaitingMessageEmail,
} from '../../supabase/functions/process-notification/message-email';

const CHAT = 'chat-1';
const ANA = 'ana';
const SAM = 'sam';
const T0 = new Date('2026-12-16T18:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

type Row = Record<string, any>;

function database() {
  const tables: Record<string, Row[]> = {
    conversation_participants: [{ conversation_id: CHAT, user_id: ANA, last_read_at: at(-60).toISOString() }],
    messages: [],
    notifications_outbox: [],
    notification_email_fallbacks: [],
  };
  const broken = new Set<string>();
  let ids = 0;
  let clock = T0;

  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let action: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let values: Row = {};
    let head = false;
    let newestFirst = false;
    let max = Infinity;
    let single = false;
    const run = () => {
      if (broken.has(table)) return { data: null, count: null, error: { message: `${table} unavailable` } };
      const rows = tables[table];
      const matching = () => rows.filter((row) => filters.every((f) => f(row)));
      if (action === 'insert') {
        rows.push({ id: `o${++ids}`, created_at: clock.toISOString(), ...values });
        return { data: null, error: null };
      }
      if (action === 'upsert') {
        if (rows.some((row) => row.dedupe_key === values.dedupe_key)) return { data: [], error: null };
        rows.push({ created_at: clock.toISOString(), ...values });
        return { data: [values], error: null };
      }
      if (action === 'update') {
        const hit = matching();
        hit.forEach((row) => Object.assign(row, values));
        return { data: hit, error: null };
      }
      if (action === 'delete') {
        const hit = new Set(matching());
        tables[table] = rows.filter((row) => !hit.has(row));
        return { data: null, error: null };
      }
      let hit = matching();
      if (newestFirst) hit = [...hit].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      hit = hit.slice(0, max);
      if (head) return { data: null, count: matching().length, error: null };
      return { data: single ? hit[0] ?? null : hit, error: null };
    };
    const query: any = {
      select: (_columns: string, options?: { head?: boolean }) => { if (options?.head) head = true; return query; },
      insert: (row: Row) => { action = 'insert'; values = row; return query; },
      upsert: (row: Row) => { action = 'upsert'; values = row; return query; },
      update: (row: Row) => { action = 'update'; values = row; return query; },
      delete: () => { action = 'delete'; return query; },
      eq: (column: string, value: unknown) => { filters.push((row) => row[column] === value); return query; },
      neq: (column: string, value: unknown) => { filters.push((row) => row[column] !== value); return query; },
      gt: (column: string, value: string) => { filters.push((row) => Date.parse(row[column]) > Date.parse(value)); return query; },
      like: (column: string, pattern: string) => { filters.push((row) => String(row[column]).startsWith(pattern.slice(0, -1))); return query; },
      order: () => { newestFirst = true; return query; },
      limit: (n: number) => { max = n; return query; },
      maybeSingle: () => { single = true; return query; },
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    };
    return query;
  };
  return {
    from,
    tables,
    broken,
    setClock: (value: Date) => { clock = value; },
    /** Sam writes to Ana. */
    write: (when: Date, message_type = 'text') =>
      tables.messages.push({ id: `m${tables.messages.length + 1}`, conversation_id: CHAT, sender_id: SAM, message_type, created_at: when.toISOString() }),
    read: (when: Date) => { tables.conversation_participants[0].last_read_at = when.toISOString(); },
  };
}

/** Sam's message, whose push could not reach Ana. */
const notice = (now: Date, body = 'On my way', quietMinutes = 0) => ({
  row: { title: 'Message from sam', body, bounty_id: 'job-1' },
  data: { type: 'message', conversationId: CHAT, senderId: SAM },
  userId: ANA,
  pushReason: 'no_deliverable_token',
  quietMinutesLeft: quietMinutes,
  now,
});

/** Runs the waiting email, as the drain does once it is due. */
async function runWaiting(db: ReturnType<typeof database>, now: Date, answer: 'sent' | 'failed' | 'no_provider' = 'sent') {
  db.setClock(now);
  const emails: { title: string; body: string }[] = [];
  const row = db.tables.notifications_outbox.find((r) => r.status === 'pending') as Row;
  const outcome = await sendWaitingMessageEmail(db, {
    row: row as any, data: row.data, userId: ANA, now,
    send: async (email) => { emails.push(email); return { result: answer, error: answer === 'failed' ? 'http_500' : null }; },
  });
  if (outcome.result !== 'later' && outcome.result !== 'failed') row.status = 'sent';
  return { outcome, emails, row };
}

describe('a message whose push could not reach someone', () => {
  it('waits a minute, then one email says everything still unread', async () => {
    const db = database();
    for (const [i, body] of ['Hi', 'I can come today', 'At 4?'].entries()) {
      db.write(at(i * 0.2));
      expect(await queueMessageEmail(db, notice(at(i * 0.2), body))).toBe('queued');
    }
    const waiting = db.tables.notifications_outbox;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      recipients: [ANA], status: 'pending', body: 'At 4?', bounty_id: 'job-1',
      scheduled_at: new Date(T0.getTime() + MESSAGE_EMAIL_WAIT_MS).toISOString(),
      data: { type: 'message', conversationId: CHAT, senderId: SAM, bountyId: 'job-1', unreadEmail: true, skipInApp: true, pushReason: 'no_deliverable_token' },
    });
    expect(isWaitingMessageEmail(waiting[0].data)).toBe(true);
    expect(isNotDueYet(waiting[0].data, T0)).toBe(true);
    expect(isNotDueYet(waiting[0].data, at(1))).toBe(false);

    const { outcome, emails } = await runWaiting(db, at(1));
    expect(outcome).toEqual({ result: 'sent', unread: 3 });
    expect(emails).toEqual([{ title: '3 new messages from sam', body: 'The latest: At 4?' }]);
  });

  it('sends nothing when they read the chat while it waited', async () => {
    const db = database();
    db.write(T0);
    await queueMessageEmail(db, notice(T0));
    db.read(at(0.5));
    const { outcome, emails } = await runWaiting(db, at(1));
    expect(outcome).toEqual({ result: 'read' });
    expect(emails).toEqual([]);
  });

  it('then at most one every half hour while the chat stays unread, and the later message is not lost', async () => {
    const db = database();
    db.write(T0);
    await queueMessageEmail(db, notice(T0, 'Are you home?'));
    await runWaiting(db, at(1));

    db.write(at(5));
    await queueMessageEmail(db, notice(at(5), 'I am outside'));
    const second = db.tables.notifications_outbox[1];
    expect(Date.parse(second.scheduled_at)).toBe(at(1).getTime() + MESSAGE_EMAIL_GAP_MS);
    // Run early all the same (a drain that ignored the time): it is put back.
    expect((await runWaiting(db, at(6))).outcome).toEqual({ result: 'later', at: second.scheduled_at });

    const { outcome, emails } = await runWaiting(db, at(31));
    expect(outcome).toEqual({ result: 'sent', unread: 1 }); // the first was already in an email
    expect(emails).toEqual([{ title: 'Message from sam', body: 'I am outside' }]);
  });

  it('after they have read and answered, the next message starts over at once', async () => {
    const db = database();
    db.write(T0);
    await queueMessageEmail(db, notice(T0));
    await runWaiting(db, at(1));
    db.read(at(40));
    db.write(at(45));
    await queueMessageEmail(db, notice(at(45), 'One more thing'));
    expect(db.tables.notifications_outbox[1].scheduled_at).toBe(at(46).toISOString());
    expect((await runWaiting(db, at(46))).outcome).toEqual({ result: 'sent', unread: 1 });
  });

  it('waits for quiet hours to end instead of never saying it', async () => {
    const db = database();
    db.write(T0);
    await queueMessageEmail(db, notice(T0, 'Morning?', 480));
    expect(db.tables.notifications_outbox[0].scheduled_at).toBe(at(480).toISOString());
  });

  it('one waiting email never sends twice, and a failed one can try again', async () => {
    const db = database();
    db.write(T0);
    await queueMessageEmail(db, notice(T0));
    expect((await runWaiting(db, at(1), 'failed')).outcome).toEqual({ result: 'failed', error: 'http_500' });
    expect(db.tables.notification_email_fallbacks).toHaveLength(0); // given back

    const { row } = await runWaiting(db, at(3));
    expect(db.tables.notification_email_fallbacks).toHaveLength(1);
    // The same row handed to a second worker.
    db.tables.notification_email_fallbacks[0].created_at = at(-60).toISOString();
    row.status = 'pending';
    const again = await runWaiting(db, at(3));
    expect(again.outcome).toEqual({ result: 'already_emailed' });
    expect(again.emails).toEqual([]);
  });

  it('a message without a conversation, or a database that refuses, is reported as not queued', async () => {
    const db = database();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await queueMessageEmail(db, { ...notice(T0), data: { type: 'message' } })).toBe('failed');
    db.broken.add('notifications_outbox');
    expect(await queueMessageEmail(db, notice(T0))).toBe('failed');
  });
});

describe('countUnread', () => {
  it('counts what the other person wrote since it was last read', async () => {
    const db = database();
    db.write(at(-90));
    expect(await countUnread(db, CHAT, ANA)).toBe(0);
    db.write(at(-10));
    db.write(at(-5), 'image');
    db.write(at(-4), 'system');
    expect(await countUnread(db, CHAT, ANA)).toBe(2);
    expect(await countUnread(db, CHAT, ANA, at(-7).toISOString())).toBe(1);
  });

  it('a chat never opened counts everything; one they left counts nothing', async () => {
    const db = database();
    db.write(at(-90));
    db.tables.conversation_participants[0].last_read_at = null;
    expect(await countUnread(db, CHAT, ANA)).toBe(1);
    db.tables.conversation_participants = [];
    expect(await countUnread(db, CHAT, ANA)).toBe(0);
  });

  it('says it cannot tell when the read fails, so the caller delivers', async () => {
    const db = database();
    db.broken.add('messages');
    expect(await countUnread(db, CHAT, ANA)).toBeNull();
    db.broken.clear();
    db.broken.add('conversation_participants');
    expect(await countUnread(db, CHAT, ANA)).toBeNull();
  });
});

describe('words and times', () => {
  it('names the sender however many there are', () => {
    expect(buildMessageEmail({ title: 'Message from sam', body: 'Hi', unread: 1 })).toEqual({ title: 'Message from sam', body: 'Hi' });
    expect(buildMessageEmail({ title: 'Message from sam', body: 'Hi', unread: 4 })).toEqual({ title: '4 new messages from sam', body: 'The latest: Hi' });
    expect(buildMessageEmail({ title: '', body: '', unread: 2 })).toEqual({ title: '2 new messages', body: '' });
  });

  it('a time just gone counts as due, so a small clock difference costs no extra round', () => {
    expect(isNotDueYet({ notBefore: new Date(T0.getTime() + 3_000).toISOString() }, T0)).toBe(false);
    expect(isNotDueYet({}, T0)).toBe(false);
    expect(isNotDueYet({ notBefore: 'nonsense' }, T0)).toBe(false);
  });

  it('knows how long is left of quiet hours, across midnight too', () => {
    const elevenAtNight = new Date('2026-12-17T04:00:00Z'); // 23:00 in New York
    expect(quietMinutesLeft(22 * 60, 7 * 60, 'America/New_York', elevenAtNight)).toBe(8 * 60);
    expect(quietMinutesLeft(22 * 60, 7 * 60, 'America/New_York', new Date('2026-12-16T17:00:00Z'))).toBe(0);
    expect(quietMinutesLeft(null, null, null, T0)).toBe(0);
    expect(quietMinutesLeft(22 * 60, 7 * 60, 'Nowhere/Special', elevenAtNight)).toBe(0);
  });

  it('takes the latest of the wait, the gap and quiet hours', () => {
    expect(nextMessageEmailAt({ now: T0, lastEmailAt: null, quietMinutesLeft: 0 })).toEqual(at(1));
    expect(nextMessageEmailAt({ now: T0, lastEmailAt: at(-10).toISOString(), quietMinutesLeft: 0 })).toEqual(at(20));
    expect(nextMessageEmailAt({ now: T0, lastEmailAt: at(-10).toISOString(), quietMinutesLeft: 90 })).toEqual(at(90));
    expect(nextMessageEmailAt({ now: T0, lastEmailAt: at(-600).toISOString(), quietMinutesLeft: 0 })).toEqual(at(1));
  });
});
