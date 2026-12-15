// Admin nudges (OPS-03): client mapping, words and the migration contract.
//
// The SQL itself is exercised on staging by scripts/sql/verify-admin-nudge-staging.sql
// (11 checks, rolled back). This suite pins what the screens rely on and the
// rules the migrations must keep: admin gate first, pinned search_path, no
// anon EXECUTE, the 24h limit, and the guarded send path.
import fs from 'fs';
import path from 'path';

const rpc = jest.fn();

jest.mock('../../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args) },
  isSupabaseConfigured: true,
}));

import type { AttentionItem } from '../../../lib/admin/needsAttentionClient';
import {
  canNudgeAgain,
  lastNudgeText,
  mapOptions,
  mapRecord,
  nextNudgeText,
  nudgeClient,
  nudgeErrorText,
  nudgeTargetsForItem,
  outcomeText,
  pickTemplate,
  type NudgeOption,
} from '../../../lib/admin/nudgeClient';

const NOW = new Date('2026-12-11T12:00:00Z');
const B = '23bd6e5d-4403-48f0-b659-81c27f7af2c5';
const P = 'e21d780e-6a3d-433a-9d02-ee19bf2bb1b0';
const H = 'c75c7945-5a8c-4c7d-a2ec-e8d99a6a487c';

function item(over: Partial<AttentionItem>): AttentionItem {
  return {
    key: 'B2:x',
    bucket: 'B2',
    urgency: 'now',
    source: 'offers',
    bountyId: B,
    userId: P,
    posterId: P,
    helperId: null,
    title: 'Move a couch',
    cls: 'external',
    waitingOn: 'poster',
    since: null,
    ageHours: 3,
    dueAt: null,
    amount: 40,
    count: 3,
    reason: '',
    suggestedAction: '',
    queue: null,
    facts: {},
    snoozedUntil: null,
    snoozeNote: null,
    ...over,
  };
}

// The history row admin_nudge_history returned over HTTP on staging, 2026-12-11.
const historyRow = {
  nudge_id: '4837d56a-9413-46f7-ad8d-b4e62d53487d',
  bounty_id: B,
  user_id: P,
  role: 'poster',
  template: 'poster_no_offers',
  title: 'No offers yet on "QA nudge fixture"',
  body: 'A photo, a clear time or a few more details help helpers say yes. It only takes a minute.',
  note: 'QA: HTTP acceptance run',
  admin_id: 'ca042ec4-65a0-4873-abc2-ce74cd6396f6',
  sent_at: '2026-12-11T06:35:14.107424+00:00',
  next_allowed_at: '2026-12-12T06:35:14.107424+00:00',
  nudges_sent: 1,
  outcome: {
    seen: false,
    state: 'queued',
    attempts: 0,
    last_error: null,
    push_error: null,
    updated_at: '2026-12-11T06:35:14.107424+00:00',
    email_error: null,
    outbox_status: 'pending',
  },
};

beforeEach(() => rpc.mockReset());

describe('mapping', () => {
  it('maps a history row', () => {
    const r = mapRecord(historyRow)!;
    expect(r).toMatchObject({ bountyId: B, userId: P, role: 'poster', template: 'poster_no_offers', nudgesSent: 1 });
    expect(r.outcome).toMatchObject({ state: 'queued', seen: false, outboxStatus: 'pending' });
  });

  it('drops a row without ids rather than inventing one', () => {
    expect(mapRecord({ ...historyRow, nudge_id: null })).toBeNull();
    expect(mapRecord(null)).toBeNull();
  });

  it('maps options, keeping refusals', () => {
    const o = mapOptions({
      bounty_id: B,
      exists: true,
      title: 'QA nudge fixture',
      people: [{ user_id: P, role: 'poster', username: 'shoal_poster' }, { user_id: 'x', role: 'admin' }],
      options: [
        { template: 'poster_unopened_offers', user_id: P, role: 'poster', eligible: false, refusal: 'There are no unopened offers on this job now.' },
        { template: 'poster_no_offers', user_id: P, role: 'poster', eligible: true, title: 'No offers yet on "QA nudge fixture"', body: 'b', opens: 'Edit this job' },
      ],
      recent: [historyRow],
    });
    expect(o.people).toEqual([{ userId: P, role: 'poster', username: 'shoal_poster' }]);
    expect(o.options[0]).toMatchObject({ eligible: false, refusal: 'There are no unopened offers on this job now.' });
    expect(o.recent).toHaveLength(1);
  });
});

describe('outcome words', () => {
  const o = (over: Record<string, unknown>) => mapRecord({ ...historyRow, outcome: { ...historyRow.outcome, ...over } })!.outcome;

  it.each([
    [{ state: 'queued' }, 'Waiting to send', 'neutral'],
    [{ state: 'sending' }, 'Sending', 'neutral'],
    [{ state: 'sent' }, 'Sent', 'success'],
    [{ state: 'sent', seen: true }, 'Sent · seen in the app', 'success'],
    [{ state: 'sent_push_failed', push_error: 'no_deliverable_token' }, "In the app, but push didn't reach a phone (no phone signed in for push)", 'warning'],
    [{ state: 'failed', last_error: 'boom' }, "Couldn't send push or email: boom", 'error'],
    [{ state: 'in_app_only' }, 'In the app only: push and email were not queued', 'warning'],
    [{ state: 'missing' }, "Couldn't check delivery: the notice is gone", 'warning'],
  ])('%j → %s', (over, label, tone) => {
    expect(outcomeText(o(over))).toEqual({ label, tone });
  });

  it('a missing outcome is "couldn\'t check", never "sent"', () => {
    expect(outcomeText(null)).toEqual({ label: "Couldn't check delivery", tone: 'warning' });
  });
});

describe('the 24h window', () => {
  const r = mapRecord(historyRow)!;
  it('blocks until next_allowed_at and says when', () => {
    expect(canNudgeAgain(r, NOW)).toBe(false);
    expect(nextNudgeText(r, NOW)).toBe('Nudge again in 19h');
    expect(lastNudgeText(r, NOW)).toBe('Nudged the poster 5h ago');
  });
  it('opens after it', () => {
    const later = new Date('2026-12-12T07:00:00Z');
    expect(canNudgeAgain(r, later)).toBe(true);
    expect(nextNudgeText(r, later)).toBeNull();
  });
  it('never nudged = allowed', () => {
    expect(canNudgeAgain(null, NOW)).toBe(true);
  });
});

describe('which Today rows get which nudge', () => {
  it.each([
    ['B2', { posterId: P }, [{ userId: P, role: 'poster', preferred: 'poster_unopened_offers' }]],
    ['B3', { posterId: P, helperId: H }, [{ userId: P, role: 'poster', preferred: 'poster_review_waiting' }]],
    ['B4', { posterId: P, helperId: H, userId: H }, [{ userId: H, role: 'helper', preferred: 'helper_silent' }]],
    ['B5', { posterId: P, helperId: H, userId: P }, [{ userId: P, role: 'poster', preferred: 'cancel_request' }]],
    ['B5', { posterId: P, helperId: H, userId: H }, [{ userId: H, role: 'helper', preferred: 'cancel_request' }]],
    // Unanswered past 48h: no userId, so who asked decides who to nudge.
    [
      'B5',
      { posterId: P, helperId: H, userId: null, waitingOn: 'admin' as const, facts: { requested_by: 'poster' } },
      [{ userId: H, role: 'helper', preferred: 'cancel_request' }],
    ],
    [
      'B5',
      { posterId: P, helperId: H, userId: null, waitingOn: 'admin' as const, facts: { requested_by: 'helper' } },
      [{ userId: P, role: 'poster', preferred: 'cancel_request' }],
    ],
    [
      'B5',
      { posterId: P, helperId: H, userId: null, waitingOn: 'admin' as const, facts: { requested_by: 'unknown' } },
      [
        { userId: P, role: 'poster', preferred: 'cancel_request' },
        { userId: H, role: 'helper', preferred: 'cancel_request' },
      ],
    ],
    ['B6', { posterId: P }, [{ userId: P, role: 'poster', preferred: null }]],
    ['B7', { posterId: P, userId: null }, [{ userId: P, role: 'poster', preferred: 'poster_no_offers' }]],
  ])('%s %j', (bucket, over, expected) => {
    expect(nudgeTargetsForItem(item({ bucket: bucket as AttentionItem['bucket'], ...over }))).toEqual(expected);
  });

  it.each(['B1', 'B8', 'B9'])('%s waits on us: no nudge', (bucket) => {
    expect(nudgeTargetsForItem(item({ bucket: bucket as AttentionItem['bucket'], helperId: H }))).toEqual([]);
  });

  it('queue rows have no job: no nudge', () => {
    expect(nudgeTargetsForItem(item({ bucket: 'B10', bountyId: null, queue: 'reports' }))).toEqual([]);
  });

  it('a deleted poster gets no button', () => {
    expect(nudgeTargetsForItem(item({ bucket: 'B7', posterId: null, userId: null }))).toEqual([]);
  });
});

describe('pickTemplate', () => {
  const opt = (template: string, eligible: boolean, userId = P): NudgeOption => ({
    template, userId, role: 'poster', username: null, eligible, refusal: eligible ? null : 'no', title: 't', body: 'b', opens: 'o',
  });
  it('uses the row\'s template when it fits', () => {
    const r = pickTemplate([opt('poster_unopened_offers', true), opt('poster_review_waiting', true)], P, 'poster_review_waiting');
    expect(r.chosen?.template).toBe('poster_review_waiting');
  });
  it('falls back to the only one that fits', () => {
    expect(pickTemplate([opt('poster_unopened_offers', false), opt('poster_no_offers', true)], P, 'poster_unopened_offers').chosen?.template).toBe('poster_no_offers');
  });
  it('asks when several fit and none was named', () => {
    const r = pickTemplate([opt('poster_unopened_offers', true), opt('poster_review_waiting', true)], P, null);
    expect(r.chosen).toBeNull();
    expect(r.fitting).toHaveLength(2);
  });
  it('ignores the other person\'s options', () => {
    expect(pickTemplate([opt('helper_silent', true, H)], P, null).fitting).toHaveLength(0);
  });
});

describe('refusal words', () => {
  it('BN429 is "Already nudged today" with the server\'s message', () => {
    const msg = 'Already nudged about this job less than an hour ago. One nudge per person per job every 24 hours; the next can go after 12 Dec 06:35 UTC.';
    expect(nudgeErrorText({ code: 'BN429', message: msg })).toEqual({ title: 'Already nudged today', message: msg });
  });
  it('55000 says the job moved on', () => {
    expect(nudgeErrorText({ code: '55000', message: 'There are no unopened offers on this job now.' }).title).toBe("This reminder doesn't fit right now");
  });
  it('42501 says not allowed', () => {
    expect(nudgeErrorText({ code: '42501', message: 'admin role required' }).title).toBe('Not allowed');
  });
});

describe('RPC calls', () => {
  it('send passes the four arguments and trims the note', async () => {
    rpc.mockResolvedValue({ data: { nudge_id: 'n', title: 't', body: 'b', sent_at: 's', next_allowed_at: 'x', outbox_id: 'o' }, error: null });
    const sent = await nudgeClient.send(B, P, 'poster_no_offers', '  From the case file  ');
    expect(rpc).toHaveBeenCalledWith('admin_send_nudge', {
      p_bounty_id: B, p_user_id: P, p_template: 'poster_no_offers', p_note: 'From the case file',
    });
    expect(sent.outboxId).toBe('o');
  });

  it('a refusal keeps its code', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'BN429', message: 'Already nudged', details: '2026-12-12T06:35:14Z' } });
    await expect(nudgeClient.send(B, P, 'poster_no_offers')).rejects.toMatchObject({ code: 'BN429', details: '2026-12-12T06:35:14Z' });
  });

  it('history dedupes ids and fails loudly', async () => {
    rpc.mockResolvedValueOnce({ data: [historyRow], error: null });
    const rows = await nudgeClient.history([B, B]);
    expect(rpc).toHaveBeenCalledWith('admin_nudge_history', { p_bounty_ids: [B] });
    expect(rows).toHaveLength(1);
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'admin role required', code: '42501' } });
    await expect(nudgeClient.history([B])).rejects.toMatchObject({ code: '42501' });
  });
});

describe('migration contract', () => {
  const dir = path.resolve(__dirname, '../../../supabase/migrations');
  const type = fs.readFileSync(path.join(dir, '20261211130000_admin_nudge_notification_type.sql'), 'utf8');
  const send = fs.readFileSync(path.join(dir, '20261211130100_admin_send_nudge.sql'), 'utf8');

  function body(sql: string, name: string): string {
    const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    expect(start).toBeGreaterThan(-1);
    return sql.slice(start, sql.indexOf('$$;', start));
  }

  it.each(['admin_send_nudge', 'admin_nudge_options', 'admin_nudge_history'])('%s: admin gate first, definer, pinned path, no anon', (fn) => {
    const b = body(send, fn);
    expect(b).toMatch(/SECURITY DEFINER\s+SET search_path = public, pg_temp/);
    const firstStatement = b.slice(b.indexOf('BEGIN') + 5).trim();
    expect(firstStatement.startsWith('PERFORM public.admin_assert_role();')).toBe(true);
    expect(send).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon;`));
  });

  it('internal helpers are not callable by anyone', () => {
    expect(send).toMatch(/REVOKE ALL ON FUNCTION public\.fn_admin_nudge_compose\(uuid, uuid, text\) FROM PUBLIC, anon, authenticated;/);
    expect(send).toMatch(/REVOKE ALL ON FUNCTION public\.fn_admin_nudge_outcome\(uuid, uuid, uuid\) FROM PUBLIC, anon, authenticated;/);
  });

  it('one per job per person per 24h, under a lock, refused with BN429', () => {
    const b = body(send, 'admin_send_nudge');
    expect(b).toMatch(/pg_advisory_xact_lock/);
    expect(b).toMatch(/an\.created_at > now\(\) - interval '24 hours'/);
    expect(b).toMatch(/ERRCODE = 'BN429'/);
    // The check runs before anything is written.
    expect(b.indexOf("ERRCODE = 'BN429'")).toBeLessThan(b.indexOf('send_system_notification'));
  });

  it('sends through the guarded path and logs it', () => {
    const b = body(send, 'admin_send_nudge');
    expect(b).toMatch(/PERFORM public\.send_system_notification\(\s*p_user_id,\s*'admin_nudge'/);
    expect(b).toMatch(/'bountyId', p_bounty_id, 'template', p_template, 'nudgeId', v_id/);
    expect(b).toMatch(/INSERT INTO public\.admin_action_log/);
    expect(b).toMatch(/'admin_nudge_sent'/);
  });

  it('the action log CHECK keeps every earlier action', () => {
    for (const a of ['force_retry_withdrawal', 'correction_note', 'release_review_reject', 'attention_snoozed', 'admin_nudge_sent']) {
      expect(send).toContain(`'${a}'::text`);
    }
  });

  it('send_system_notification still refuses end users anything but disputes', () => {
    expect(type).toMatch(/IF p_type NOT IN \('dispute_created', 'workflow_dispute_created', 'dispute_resolved'\) THEN/);
    expect(type).toMatch(/'admin_nudge'\n  \) THEN\n    RAISE EXCEPTION 'Unsupported notification type/);
    expect(type).toMatch(/WHEN p_type = 'admin_nudge' THEN 'marketplace'/);
    expect(type).toMatch(/REVOKE ALL ON FUNCTION public\.send_system_notification\(uuid, text, text, text, jsonb\) FROM PUBLIC, anon;/);
  });

  it('the edge function and the app agree on the category', () => {
    const edge = fs.readFileSync(path.resolve(__dirname, '../../../supabase/functions/process-notification/index.ts'), 'utf8');
    expect(edge).toMatch(/admin_nudge: 'marketplace'/);
  });
});
