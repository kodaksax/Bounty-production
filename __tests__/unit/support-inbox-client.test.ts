/**
 * Support inbox client (COM-03): mapping of admin_support_* results, the RPC
 * calls the screen makes, and the People-list link text.
 */
const rpc = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args) },
}));

import {
  caseKindLabel,
  formatCaseAge,
  mapSupportCaseList,
  mapSupportFeedback,
  mapSupportNotes,
  supportInboxClient,
  supportLinkText,
} from '../../lib/admin/supportInboxClient';

const caseRow = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  kind: 'geocode_failed',
  channel: 'system',
  status: 'open',
  summary: 'No address',
  metadata: { reason: 'no_address', nested: { x: 1 } },
  created_at: '2026-10-13T00:00:00Z',
  age_hours: 1400.5,
  poster_id: 'p1',
  poster_name: 'pat',
  can_reply: true,
  cls: 'external',
  bounty_id: 'b1',
  bounty_title: 'Fix fence',
  assigned_to: null,
  note_count: '2',
  ...over,
});

describe('mapping', () => {
  it('maps a case list, counts included, numbers from strings', () => {
    const list = mapSupportCaseList({
      items: [caseRow()],
      counts: { open: '8', in_progress: 1, resolved: 0, oldest_open_at: '2026-10-13T00:00:00Z' },
    });
    expect(list.counts).toEqual({ open: 8, inProgress: 1, resolved: 0, oldestOpenAt: '2026-10-13T00:00:00Z' });
    expect(list.items[0]).toMatchObject({
      id: 'c1',
      status: 'open',
      posterName: 'pat',
      canReply: true,
      cls: 'external',
      noteCount: 2,
      ageHours: 1400.5,
      assignedTo: null,
    });
  });

  it('never treats a missing class as external', () => {
    const [c] = mapSupportCaseList({ items: [caseRow({ cls: null })] }).items;
    expect(c.cls).toBe('unknown');
  });

  it('can_reply is only true when the server says so', () => {
    const [c] = mapSupportCaseList({ items: [caseRow({ can_reply: undefined })] }).items;
    expect(c.canReply).toBe(false);
  });

  it('maps history in order with plain kinds', () => {
    const h = mapSupportNotes({
      case: caseRow(),
      notes: [
        { id: 'n1', kind: 'note', body: 'a', created_at: 't1', admin_name: 'ops' },
        { id: 'n2', kind: 'reply', body: 'b', created_at: 't2' },
        { id: 'n3', kind: 'resolution', body: 'c', created_at: 't3' },
      ],
    });
    expect(h.notes.map((n) => n.kind)).toEqual(['note', 'reply', 'resolution']);
    expect(h.notes[0].adminName).toBe('ops');
  });

  it('maps feedback with waiting flag and counts', () => {
    const f = mapSupportFeedback({
      items: [{ id: 'f1', title: 'Crash', description: 'd', status: 'open', waiting: true, cls: 'internal', created_at: 't' }],
      counts: { waiting: 1, total: 4 },
    });
    expect(f.counts).toEqual({ waiting: 1, total: 4 });
    expect(f.items[0]).toMatchObject({ id: 'f1', waiting: true, cls: 'internal', userName: null });
  });

  it('labels kinds in plain words and falls back to the raw kind', () => {
    expect(caseKindLabel('geocode_failed')).toBe('In-person job with no usable address');
    expect(caseKindLabel('brand_new_kind')).toBe('brand new kind');
  });

  it('formats ages', () => {
    expect(formatCaseAge(0.5)).toBe('30m');
    expect(formatCaseAge(30)).toBe('30h');
    expect(formatCaseAge(50)).toBe('2d 2h');
    expect(formatCaseAge(1400)).toBe('58d');
    expect(formatCaseAge(null)).toBe('');
  });
});

describe('supportInboxClient', () => {
  beforeEach(() => rpc.mockReset());

  it('lists open external cases by default', async () => {
    rpc.mockResolvedValue({ data: { items: [], counts: {} }, error: null });
    await supportInboxClient.listCases('open');
    expect(rpc).toHaveBeenCalledWith('admin_support_cases', { p_status: 'open', p_class: 'external', p_limit: 200 });
  });

  it('throws when the list fails, so the screen never shows 0', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'admin role required' } });
    await expect(supportInboxClient.listCases('open')).rejects.toThrow('admin role required');
    await expect(supportInboxClient.listFeedback('ideas')).rejects.toThrow('admin role required');
  });

  it('takes a case for yourself with a null assignee', async () => {
    rpc.mockResolvedValue({ data: caseRow({ status: 'in_progress', assigned_to: 'me' }), error: null });
    const c = await supportInboxClient.assign('c1');
    expect(rpc).toHaveBeenCalledWith('admin_assign_support_case', { p_case_id: 'c1', p_admin_id: null });
    expect(c.status).toBe('in_progress');
  });

  it('refuses empty notes, replies and resolutions before calling', async () => {
    await expect(supportInboxClient.addNote('c1', '  ')).rejects.toThrow();
    await expect(supportInboxClient.reply('c1', '')).rejects.toThrow();
    await expect(supportInboxClient.resolve('c1', ' ')).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('replies through admin_reply_support_case and reports a deduped double tap', async () => {
    rpc.mockResolvedValue({ data: { note_id: 'n', already_sent: true }, error: null });
    const r = await supportInboxClient.reply('c1', ' Fixed it ');
    expect(rpc).toHaveBeenCalledWith('admin_reply_support_case', { p_case_id: 'c1', p_body: 'Fixed it' });
    expect(r.alreadySent).toBe(true);
  });

  it('resolves with the note and passes through already_resolved', async () => {
    rpc.mockResolvedValue({ data: { id: 'c1', already_resolved: true }, error: null });
    const r = await supportInboxClient.resolve('c1', 'done');
    expect(rpc).toHaveBeenCalledWith('admin_resolve_support_case', { p_case_id: 'c1', p_note: 'done' });
    expect(r.alreadyResolved).toBe(true);
  });

  it('reads feedback and ideas by source', async () => {
    rpc.mockResolvedValue({ data: { items: [], counts: {} }, error: null });
    await supportInboxClient.listFeedback('feedback', 'all');
    expect(rpc).toHaveBeenCalledWith('admin_support_feedback', { p_source: 'feedback', p_class: 'all', p_limit: 200 });
  });
});

describe('supportLinkText', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  it('names the open count and the oldest', () => {
    expect(supportLinkText({ kind: 'ok', open: 9, oldestAt: '2026-10-13T00:00:00Z' }, now)).toBe('Support inbox · 9 open, oldest 59d');
  });
  it('says nothing open only when the read worked', () => {
    expect(supportLinkText({ kind: 'ok', open: 0, oldestAt: null }, now)).toBe('Support inbox · nothing open');
    expect(supportLinkText({ kind: 'error' }, now)).toBe("Support inbox · couldn't check open cases");
    expect(supportLinkText({ kind: 'loading' }, now)).toBe('Support inbox');
  });
});
