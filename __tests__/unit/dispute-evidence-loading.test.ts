/**
 * Evidence lives in dispute_evidence. The admin page, the admin queue and the
 * job's dispute page read evidence_json instead, a column nothing has written
 * for months, so they showed none.
 */
const mockFrom = jest.fn();
jest.mock('../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { from: (t: string) => mockFrom(t), auth: { getSession: jest.fn() }, rpc: jest.fn() },
}));
jest.mock('../../lib/utils/error-logger', () => ({ logger: { error: jest.fn(), info: jest.fn(), warning: jest.fn(), warn: jest.fn() } }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { disputeService } from '../../lib/services/dispute-service';

/** A PostgREST builder: every filter returns itself, awaiting it gives the result. */
function table(result: { data?: unknown; error?: unknown }) {
  const builder: any = new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? (ok: any, bad: any) => Promise.resolve({ data: null, error: null, ...result }).then(ok, bad) : () => builder),
  });
  return builder;
}
const tables = (map: Record<string, { data?: unknown; error?: unknown }>) => mockFrom.mockImplementation((t: string) => table(map[t] ?? {}));
const row = { id: 'e1', dispute_id: 7, uploaded_by: 'u1', type: 'image', content: 'https://x.test/a.jpg', description: null, mime_type: 'image/jpeg', file_size: 12, created_at: '2026-12-16T10:00:00Z' };

beforeEach(() => jest.clearAllMocks());

it('maps the stored rows for a screen', async () => {
  tables({ dispute_evidence: { data: [row] } });
  await expect(disputeService.loadDisputeEvidence('7')).resolves.toEqual([
    { id: 'e1', disputeId: '7', uploadedBy: 'u1', type: 'image', content: 'https://x.test/a.jpg', description: undefined, mimeType: 'image/jpeg', fileSize: 12, uploadedAt: '2026-12-16T10:00:00Z' },
  ]);
});

it('throws when it could not be read, instead of looking like there is none', async () => {
  tables({ dispute_evidence: { error: { message: 'permission denied' } } });
  await expect(disputeService.loadDisputeEvidence('7')).rejects.toEqual({ message: 'permission denied' });
});

describe('the admin queue', () => {
  const disputes = [{ id: 7, bounty_id: 'b', status: 'open', escalated: true, escalated_at: 'then' }, { id: 8, bounty_id: 'c', status: 'open' }];

  it('counts each dispute’s evidence and keeps the escalated flag', async () => {
    tables({ bounty_disputes: { data: disputes }, dispute_evidence: { data: [{ dispute_id: 7 }, { dispute_id: 7 }] } });
    await expect(disputeService.getAllActiveDisputes()).resolves.toMatchObject([
      { id: 7, evidenceCount: 2, escalated: true, escalatedAt: 'then' },
      { id: 8, evidenceCount: 0, escalated: false },
    ]);
  });

  it('still lists the disputes when the count fails, without claiming zero', async () => {
    tables({ bounty_disputes: { data: disputes }, dispute_evidence: { error: { message: 'timeout' } } });
    const list = await disputeService.getAllActiveDisputes();
    expect(list).toHaveLength(2);
    expect(list[0].evidenceCount).toBeUndefined();
  });
});

describe('the screens', () => {
  const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');

  it.each(['app/admin/disputes/[id].tsx', 'app/bounty/[id]/dispute.tsx', 'app/dispute/[disputeId].tsx'])('%s opens evidence', file => {
    expect(read(file)).toMatch(/<EvidenceContent item=/);
    expect(read(file)).not.toMatch(/dispute\.evidence\b/);
  });

  it('an admin is told when evidence did not load, before deciding about money', () => {
    const src = read('app/admin/disputes/[id].tsx');
    expect(src).toMatch(/loadDisputeEvidence\(id\)\.catch\(\(\) => null\)/);
    expect(src).toContain("The evidence didn't load");
  });
});
