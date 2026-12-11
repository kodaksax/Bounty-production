/**
 * Unit tests for Report Service - Admin Notifications and Statistics
 * Tests admin notification creation and report statistics aggregation
 */

// Mock supabase before importing the service
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: jest.fn(),
    rpc: jest.fn(),
  },
}));

// Mock data-utils
jest.mock('../../../lib/utils/data-utils', () => ({
  getCurrentUserId: jest.fn(),
}));

import { reportService, REPORT_REASONS } from '../../../lib/services/report-service';

const { supabase } = require('../../../lib/supabase');
const { getCurrentUserId } = require('../../../lib/utils/data-utils');

describe('Report Service', () => {
  // Mock chain builder for Supabase queries
  const createMockQueryChain = (finalResult: any) => {
    const chain: any = {};
    chain.select = jest.fn().mockReturnValue(chain);
    chain.eq = jest.fn().mockReturnValue(chain);
    chain.in = jest.fn().mockReturnValue(chain);
    chain.insert = jest.fn().mockResolvedValue(finalResult);
    chain.update = jest.fn().mockReturnValue(chain);
    chain.order = jest.fn().mockReturnValue(chain);
    // getAllReports is bounded; the chain must model .limit() or the query
    // throws before it ever resolves.
    chain.limit = jest.fn().mockReturnValue(chain);
    
    // For queries that resolve immediately
    Object.defineProperty(chain, 'then', {
      value: (resolve: any) => resolve(finalResult),
      writable: true,
      configurable: true,
    });
    
    return chain;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    getCurrentUserId.mockReturnValue('reporter-123');
  });

  describe('REPORT_REASONS', () => {
    it('should have correct report reason definitions', () => {
      expect(REPORT_REASONS).toHaveLength(4);
      expect(REPORT_REASONS).toContainEqual({ id: 'spam', label: 'Spam or misleading' });
      expect(REPORT_REASONS).toContainEqual({ id: 'harassment', label: 'Harassment or bullying' });
      expect(REPORT_REASONS).toContainEqual({ id: 'inappropriate', label: 'Inappropriate content' });
      expect(REPORT_REASONS).toContainEqual({ id: 'fraud', label: 'Scam or fraud' });
    });
  });

  // SEC-08: the client used to insert into `admin_notifications`, a table that
  // never existed (the error was swallowed, so no admin was ever told). Admins
  // are now paged by the AFTER INSERT trigger on public.reports
  // (20261208130000_admin_notify_on_report_and_dispute_escalation.sql), which
  // runs for every writer. The service must write only the report.
  describe('Admin paging is done by a database trigger (SEC-08)', () => {
    const cases: Array<[string, () => Promise<{ success: boolean }>]> = [
      ['bounty', () => reportService.reportBounty('bounty-123', 'fraud', 'This is a scam')],
      ['user', () => reportService.reportUser('user-456', 'harassment', 'Threatening messages')],
      ['message', () => reportService.reportMessage('msg-789', 'spam', 'Promotional spam')],
      ['rating', () => reportService.reportRating('rating-1', 'inappropriate', 'Rude')],
    ];

    it.each(cases)('reporting a %s writes only to `reports`', async (_name, run) => {
      const reportChain = createMockQueryChain({ error: null });
      const tables: string[] = [];
      supabase.from.mockImplementation((table: string) => {
        tables.push(table);
        return reportChain;
      });

      const result = await run();

      expect(result.success).toBe(true);
      expect(tables).toEqual(['reports']);
      expect(reportChain.insert).toHaveBeenCalledTimes(1);
    });

    it('never reaches for the nonexistent admin_notifications table', async () => {
      const reportChain = createMockQueryChain({ error: null });
      const tables: string[] = [];
      supabase.from.mockImplementation((table: string) => {
        tables.push(table);
        return reportChain;
      });

      await reportService.reportBounty('bounty-123', 'fraud', 'Scam detected');

      expect(tables).not.toContain('admin_notifications');
    });
  });

  describe('Report Statistics Aggregation', () => {
    it('should aggregate report statistics correctly', async () => {
      // Mock parallel count queries
      const mockCountResults = [
        { count: 5, error: null },  // pending
        { count: 3, error: null },  // reviewed
        { count: 10, error: null }, // resolved
        { count: 2, error: null },  // dismissed
        { count: 4, error: null },  // highPriority
      ];

      let queryIndex = 0;
      supabase.from.mockImplementation(() => {
        const result = mockCountResults[queryIndex];
        queryIndex = Math.min(queryIndex + 1, mockCountResults.length - 1);
        return createMockQueryChain(result);
      });

      const result = await reportService.getReportStats();

      expect(result.success).toBe(true);
      expect(result.stats).toBeDefined();
      expect(result.stats?.pending).toBe(5);
      expect(result.stats?.reviewed).toBe(3);
      expect(result.stats?.resolved).toBe(10);
      expect(result.stats?.dismissed).toBe(2);
      expect(result.stats?.highPriority).toBe(4);
    });

    it('should handle database errors in statistics query', async () => {
      const errorChain = createMockQueryChain({ count: null, error: { message: 'Database connection failed' } });
      supabase.from.mockReturnValue(errorChain);

      const result = await reportService.getReportStats();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Database connection failed');
    });

    it('should return zero counts when no reports exist', async () => {
      const mockCountResults = [
        { count: 0, error: null },
        { count: 0, error: null },
        { count: 0, error: null },
        { count: 0, error: null },
        { count: 0, error: null },
      ];

      let queryIndex = 0;
      supabase.from.mockImplementation(() => {
        const result = mockCountResults[queryIndex];
        queryIndex = Math.min(queryIndex + 1, mockCountResults.length - 1);
        return createMockQueryChain(result);
      });

      const result = await reportService.getReportStats();

      expect(result.success).toBe(true);
      expect(result.stats?.pending).toBe(0);
      expect(result.stats?.reviewed).toBe(0);
      expect(result.stats?.resolved).toBe(0);
      expect(result.stats?.dismissed).toBe(0);
      expect(result.stats?.highPriority).toBe(0);
    });

    it('should handle null counts gracefully', async () => {
      const mockCountResults = [
        { count: null, error: null },
        { count: null, error: null },
        { count: null, error: null },
        { count: null, error: null },
        { count: null, error: null },
      ];

      let queryIndex = 0;
      supabase.from.mockImplementation(() => {
        const result = mockCountResults[queryIndex];
        queryIndex = Math.min(queryIndex + 1, mockCountResults.length - 1);
        return createMockQueryChain(result);
      });

      const result = await reportService.getReportStats();

      expect(result.success).toBe(true);
      expect(result.stats?.pending).toBe(0);
      expect(result.stats?.reviewed).toBe(0);
      expect(result.stats?.resolved).toBe(0);
      expect(result.stats?.dismissed).toBe(0);
      expect(result.stats?.highPriority).toBe(0);
    });
  });

  describe('Report Submission', () => {
    it('should require authentication for reporting', async () => {
      getCurrentUserId.mockReturnValue(null);

      const result = await reportService.reportBounty('bounty-123', 'spam', 'Test');

      expect(result.success).toBe(false);
      expect(result.error).toBe('User not authenticated');
    });

    it('should successfully submit a bounty report', async () => {
      const reportChain = createMockQueryChain({ error: null });

      supabase.from.mockImplementation((table: string) => {
        if (table === 'reports') return reportChain;
        return reportChain;
      });

      const result = await reportService.reportBounty('bounty-123', 'fraud', 'Suspicious activity');

      expect(result.success).toBe(true);
      expect(reportChain.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          content_type: 'bounty',
          content_id: 'bounty-123',
          reason: 'fraud',
          details: 'Suspicious activity',
          status: 'pending',
        })
      );
    });

    // Regression test: the `reports` table's actual reporter column is
    // `reporter_id`, not `user_id` -- inserting `user_id` was silently
    // failing against the live schema (PostgREST rejects unknown columns).
    it('should insert reporter_id (not user_id) matching the live reports schema', async () => {
      const reportChain = createMockQueryChain({ error: null });

      supabase.from.mockImplementation((table: string) => {
        if (table === 'reports') return reportChain;
        return reportChain;
      });

      await reportService.reportBounty('bounty-123', 'fraud', 'Suspicious activity');
      expect(reportChain.insert).toHaveBeenCalledWith(
        expect.objectContaining({ reporter_id: 'reporter-123' })
      );
      const insertedPayload = reportChain.insert.mock.calls[0][0];
      expect(insertedPayload.user_id).toBeUndefined();

      await reportService.reportUser('user-456', 'harassment', 'Threatening messages');
      expect(reportChain.insert).toHaveBeenCalledWith(
        expect.objectContaining({ reporter_id: 'reporter-123' })
      );

      await reportService.reportMessage('msg-789', 'spam', 'Promotional spam');
      expect(reportChain.insert).toHaveBeenCalledWith(
        expect.objectContaining({ reporter_id: 'reporter-123' })
      );
    });

    it('should handle report submission errors', async () => {
      const reportChain = createMockQueryChain({ error: { message: 'Database error' } });
      supabase.from.mockReturnValue(reportChain);

      const result = await reportService.reportBounty('bounty-123', 'spam', 'Test');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Database error');
    });
  });

  describe('getAllReports', () => {
    it('enriches reports with the reporter username from public_profiles', async () => {
      const reports = [
        { id: 'report-1', reporter_id: 'reporter-123', content_type: 'bounty', status: 'pending', created_at: '2026-01-01' },
      ];
      const reportsChain = createMockQueryChain({ data: reports, error: null });
      const profilesChain = {
        select: jest.fn().mockReturnValue({
          in: jest.fn().mockResolvedValue({
            data: [{ id: 'reporter-123', username: '@safeuser' }],
            error: null,
          }),
        }),
      };

      supabase.from.mockImplementation((table: string) => {
        if (table === 'reports') return reportsChain;
        if (table === 'public_profiles') return profilesChain;
        throw new Error(`Unexpected table: ${table}`);
      });

      const result = await reportService.getAllReports();

      expect(result.success).toBe(true);
      expect(result.reports?.[0]).toEqual(
        expect.objectContaining({ reporter_id: 'reporter-123', reporter_name: '@safeuser' })
      );
    });

    it('returns reports without names if the profile lookup fails (non-fatal)', async () => {
      const reports = [
        { id: 'report-1', reporter_id: 'reporter-123', content_type: 'bounty', status: 'pending', created_at: '2026-01-01' },
      ];
      const reportsChain = createMockQueryChain({ data: reports, error: null });
      const profilesChain = {
        select: jest.fn().mockReturnValue({
          in: jest.fn().mockResolvedValue({ data: null, error: { message: 'lookup failed' } }),
        }),
      };

      supabase.from.mockImplementation((table: string) => {
        if (table === 'reports') return reportsChain;
        if (table === 'public_profiles') return profilesChain;
        throw new Error(`Unexpected table: ${table}`);
      });

      const result = await reportService.getAllReports();

      expect(result.success).toBe(true);
      expect(result.reports?.[0].reporter_id).toBe('reporter-123');
      expect(result.reports?.[0].reporter_name).toBeUndefined();
    });

    it('surfaces database errors instead of falling back to fake data', async () => {
      const reportsChain = createMockQueryChain({ data: null, error: { message: 'Database error' } });
      supabase.from.mockReturnValue(reportsChain);

      const result = await reportService.getAllReports();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Database error');
    });
  });

  describe('decideReport (admin_decide_report)', () => {
    beforeEach(() => {
      supabase.rpc.mockReset();
      supabase.from.mockClear();
    });

    it('sends the decision and note to admin_decide_report, never a direct update', async () => {
      supabase.rpc.mockResolvedValue({ data: { id: 'report-123', reviewed_at: '2026-12-11T00:00:00Z' }, error: null });

      const result = await reportService.decideReport('report-123', 'resolved', '  User banned ');

      expect(result).toEqual({ success: true, unchanged: false, reviewedAt: '2026-12-11T00:00:00Z' });
      expect(supabase.rpc).toHaveBeenCalledWith('admin_decide_report', {
        p_report_id: 'report-123',
        p_decision: 'resolved',
        p_note: 'User banned',
      });
      expect(supabase.from).not.toHaveBeenCalledWith('reports');
    });

    it('refuses to resolve or dismiss without a note, before any call', async () => {
      const result = await reportService.decideReport('report-123', 'dismissed', '   ');
      expect(result.success).toBe(false);
      expect(supabase.rpc).not.toHaveBeenCalled();
    });

    it('allows "reviewed" without a note', async () => {
      supabase.rpc.mockResolvedValue({ data: { id: 'report-123' }, error: null });
      const result = await reportService.decideReport('report-123', 'reviewed');
      expect(result.success).toBe(true);
      expect(supabase.rpc).toHaveBeenCalledWith('admin_decide_report', {
        p_report_id: 'report-123',
        p_decision: 'reviewed',
        p_note: null,
      });
    });

    it('reports a repeat as unchanged', async () => {
      supabase.rpc.mockResolvedValue({ data: { id: 'report-123', unchanged: true }, error: null });
      const result = await reportService.decideReport('report-123', 'resolved', 'same');
      expect(result.unchanged).toBe(true);
    });

    it('surfaces the server error', async () => {
      supabase.rpc.mockResolvedValue({ data: null, error: { message: 'admin role required' } });
      const result = await reportService.decideReport('report-123', 'resolved', 'x');
      expect(result).toEqual({ success: false, error: 'admin role required' });
    });
  });
});
