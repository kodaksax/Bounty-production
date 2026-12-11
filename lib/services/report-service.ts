/**
 * Report Service
 * Handles reporting of bounties and other content for moderation
 */

import { supabase } from '../supabase';
import { getCurrentUserId } from '../utils/data-utils';

export type ReportReasonId = 'spam' | 'harassment' | 'inappropriate' | 'fraud';
export type ReportStatus = 'pending' | 'reviewed' | 'resolved' | 'dismissed';
export type ReportContentType = 'bounty' | 'profile' | 'message' | 'rating';

export interface ReportReason {
  id: ReportReasonId;
  label: string;
}

/** Shape of a report record from the database */
export interface ReportRecord {
  id: string;
  reporter_id: string;
  content_type: ReportContentType;
  content_id: string;
  reason: ReportReasonId;
  details?: string;
  status: ReportStatus;
  created_at: string;
  reviewed_at?: string;
  resolution_notes?: string;
}

export const REPORT_REASONS: ReportReason[] = [
  { id: 'spam', label: 'Spam or misleading' },
  { id: 'harassment', label: 'Harassment or bullying' },
  { id: 'inappropriate', label: 'Inappropriate content' },
  { id: 'fraud', label: 'Scam or fraud' },
];

// Admins are paged by the AFTER INSERT trigger on public.reports
// (trg_reports_notify_admins -> fn_notify_admins, 20261208130000). There used
// to be a client insert into `admin_notifications` here; that table never
// existed and the error was swallowed, so nobody was ever notified.

export const reportService = {
  /**
   * Report a bounty for moderation review
   */
  async reportBounty(
    bountyId: string | number,
    reason: 'spam' | 'harassment' | 'inappropriate' | 'fraud',
    details?: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const userId = getCurrentUserId();
      if (!userId) {
        return { success: false, error: 'User not authenticated' };
      }

      const { error } = await supabase.from('reports').insert({
        reporter_id: userId,
        content_type: 'bounty',
        content_id: String(bountyId),
        reason,
        details: details || '',
        status: 'pending',
      });

      if (error) {
        console.error('Error submitting bounty report:', error);
        return { success: false, error: error.message };
      }


      return { success: true };
    } catch (error) {
      console.error('Error reporting bounty:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to report bounty',
      };
    }
  },

  /**
   * Report a user profile
   */
  async reportUser(
    userId: string,
    reason: 'spam' | 'harassment' | 'inappropriate' | 'fraud',
    details?: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const reporterId = getCurrentUserId();
      if (!reporterId) {
        return { success: false, error: 'User not authenticated' };
      }

      const { error } = await supabase.from('reports').insert({
        reporter_id: reporterId,
        content_type: 'profile',
        content_id: userId,
        reason,
        details: details || '',
        status: 'pending',
      });

      if (error) {
        console.error('Error submitting user report:', error);
        return { success: false, error: error.message };
      }


      return { success: true };
    } catch (error) {
      console.error('Error reporting user:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to report user',
      };
    }
  },

  /**
   * Report a message for moderation review
   */
  async reportMessage(
    messageId: string,
    reason: 'spam' | 'harassment' | 'inappropriate' | 'fraud',
    details?: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const userId = getCurrentUserId();
      if (!userId) {
        return { success: false, error: 'User not authenticated' };
      }

      const { error } = await supabase.from('reports').insert({
        reporter_id: userId,
        content_type: 'message',
        content_id: messageId,
        reason,
        details: details || '',
        status: 'pending',
      });

      if (error) {
        console.error('Error submitting message report:', error);
        return { success: false, error: error.message };
      }


      return { success: true };
    } catch (error) {
      console.error('Error reporting message:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to report message',
      };
    }
  },

  /**
   * Report a rating/review for moderation review. Reuses the same generic
   * `reports` table as bounty/profile/message reports -- content_type has no
   * DB check constraint, so 'rating' needed no migration to add.
   */
  async reportRating(
    ratingId: string,
    reason: 'spam' | 'harassment' | 'inappropriate' | 'fraud',
    details?: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const userId = getCurrentUserId();
      if (!userId) {
        return { success: false, error: 'User not authenticated' };
      }

      const { error } = await supabase.from('reports').insert({
        reporter_id: userId,
        content_type: 'rating',
        content_id: ratingId,
        reason,
        details: details || '',
        status: 'pending',
      });

      if (error) {
        console.error('Error submitting rating report:', error);
        return { success: false, error: error.message };
      }


      return { success: true };
    } catch (error) {
      console.error('Error reporting rating:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to report rating',
      };
    }
  },

  /**
   * Get all reports (admin only)
   */
  async getAllReports(filters?: {
    status?: 'pending' | 'reviewed' | 'resolved' | 'dismissed';
    content_type?: 'bounty' | 'profile' | 'message';
    /** Rows to return. Bounded so the moderation queue stays usable as the
     *  platform grows; this query previously had no LIMIT at all. */
    limit?: number;
  }): Promise<{ success: boolean; reports?: any[]; error?: string }> {
    try {
      const limit = Math.max(1, Math.min(filters?.limit ?? 200, 500));
      let query = supabase
        .from('reports')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);

      if (filters?.status) {
        query = query.eq('status', filters.status);
      }
      if (filters?.content_type) {
        query = query.eq('content_type', filters.content_type);
      }

      const { data, error } = await query;

      if (error) {
        console.error('Error fetching reports:', error);
        return { success: false, error: error.message };
      }

      const reports = data || [];

      // Enrich with the reporter's display name. `profiles` SELECT RLS is
      // effectively self-only for non-admins, so embedding via a join would
      // resolve to null for every row here; use the public_profiles view
      // instead (same pattern as blockingService.getBlockedUsers).
      // Reporters and the admins who decided (reviewed_by), in one read.
      const reporterIds = Array.from(
        new Set(
          reports.flatMap((r: any) => [r.reporter_id, r.reviewed_by]).filter(Boolean)
        )
      );

      if (reporterIds.length > 0) {
        const { data: profiles, error: profilesError } = await supabase
          .from('public_profiles')
          .select('id, username')
          .in('id', reporterIds);

        if (!profilesError && profiles) {
          const nameById = new Map(profiles.map((p: any) => [String(p.id), p.username]));
          for (const r of reports as any[]) {
            r.reporter_name = nameById.get(String(r.reporter_id));
            if (r.reviewed_by) r.reviewer_name = nameById.get(String(r.reviewed_by));
          }
        }
      }

      return { success: true, reports };
    } catch (error) {
      console.error('Error fetching reports:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to fetch reports',
      };
    }
  },

  /**
   * Decide a report (admin only), through admin_decide_report
   * (20261211150300). The database records who decided (reviewed_by), when,
   * the note, and an admin_action_log row. Resolving or dismissing needs a
   * note; "reviewed" (still looking) doesn't. The old direct UPDATE recorded
   * no decider and is now refused by the database.
   */
  async decideReport(
    reportId: string,
    decision: 'reviewed' | 'resolved' | 'dismissed',
    note?: string
  ): Promise<{ success: boolean; unchanged?: boolean; reviewedAt?: string; error?: string }> {
    const trimmed = note?.trim() || null;
    if (decision !== 'reviewed' && !trimmed) {
      return { success: false, error: 'Say why: a note is required to resolve or dismiss a report.' };
    }
    try {
      const { data, error } = await supabase.rpc('admin_decide_report', {
        p_report_id: reportId,
        p_decision: decision,
        p_note: trimmed,
      });
      if (error) {
        console.error('Error deciding report:', error);
        return { success: false, error: error.message };
      }
      const row = (data ?? {}) as { unchanged?: boolean; reviewed_at?: string };
      return { success: true, unchanged: row.unchanged === true, reviewedAt: row.reviewed_at };
    } catch (error) {
      console.error('Error deciding report:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to decide the report',
      };
    }
  },

  /**
   * Get report statistics for admin dashboard
   */
  async getReportStats(): Promise<{ 
    success: boolean; 
    stats?: {
      pending: number;
      reviewed: number;
      resolved: number;
      dismissed: number;
      highPriority: number;
    }; 
    error?: string 
  }> {
    try {
      // Use parallel count queries for each status and high-priority reasons
      const [pending, reviewed, resolved, dismissed, highPriority] = await Promise.all([
        supabase.from('reports').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
        supabase.from('reports').select('*', { count: 'exact', head: true }).eq('status', 'reviewed'),
        supabase.from('reports').select('*', { count: 'exact', head: true }).eq('status', 'resolved'),
        supabase.from('reports').select('*', { count: 'exact', head: true }).eq('status', 'dismissed'),
        supabase.from('reports').select('*', { count: 'exact', head: true }).in('reason', ['fraud', 'harassment']),
      ]);

      // Check for errors in any of the queries
      if (
        pending.error ||
        reviewed.error ||
        resolved.error ||
        dismissed.error ||
        highPriority.error
      ) {
        const errorMsg =
          pending.error?.message ||
          reviewed.error?.message ||
          resolved.error?.message ||
          dismissed.error?.message ||
          highPriority.error?.message ||
          'Unknown error';
        return { success: false, error: errorMsg };
      }

      const stats = {
        pending: pending.count ?? 0,
        reviewed: reviewed.count ?? 0,
        resolved: resolved.count ?? 0,
        dismissed: dismissed.count ?? 0,
        highPriority: highPriority.count ?? 0,
      };
      return { success: true, stats };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get stats',
      };
    }
  },
};
