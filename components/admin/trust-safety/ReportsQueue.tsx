// components/admin/trust-safety/ReportsQueue.tsx — the Reports tab of the
// Trust & Safety queue (app/admin/trust-safety.tsx). Was app/admin/reports.tsx,
// one of two screens both titled "Moderation Queue" (UX-07).
//
// Decisions go through admin_decide_report (COM-04, SEC-07): the database
// records who decided, when and why, and writes the Audit Log. Resolving or
// dismissing needs a note, typed inline (the confirm sheet has no text field).
import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AppTheme } from '../../../lib/themes/types';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AdminCard } from '../AdminCard';
import { ReasonForm } from '../ReasonForm';
import { errorMessage, useAdminSheet, type ChoiceOption } from '../ConfirmSheet';
import { adminDataClient } from '../../../lib/admin/adminDataClient';
import { ROUTES } from '../../../lib/routes';
import { reportService } from '../../../lib/services/report-service';
import type { EnhancedReport, ReportStats } from '../../../lib/types-admin';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import { withAlpha } from '../../../lib/utils';

type FilterStatus = 'all' | 'pending' | 'reviewed' | 'resolved' | 'dismissed';
type SortOption = 'newest' | 'oldest' | 'priority';
type ReportAction = 'view' | 'reviewed' | 'resolved' | 'suspend' | 'ban' | 'dismissed';

/**
 * Calculate priority based on report reason and age.
 * Fraud and harassment reports escalate to critical after a time threshold.
 */
function calculatePriority(
  reason: string,
  createdAt: string
): 'low' | 'medium' | 'high' | 'critical' {
  const ageHours = (Date.now() - new Date(createdAt).getTime()) / (1000 * 60 * 60);

  // Fraud and harassment are always higher priority
  if (reason === 'fraud') return ageHours > 24 ? 'critical' : 'high';
  if (reason === 'harassment') return ageHours > 48 ? 'critical' : 'high';
  if (reason === 'inappropriate') return ageHours > 72 ? 'high' : 'medium';
  if (reason === 'spam') return ageHours > 96 ? 'medium' : 'low';

  return 'low';
}

/**
 * Calculate stats from a list of reports.
 * Extracted for reusability and maintainability.
 */
function calculateStatsFromReports(reports: EnhancedReport[]): ReportStats {
  return {
    pending: reports.filter((r) => r.status === 'pending').length,
    reviewed: reports.filter((r) => r.status === 'reviewed').length,
    resolved: reports.filter((r) => r.status === 'resolved').length,
    dismissed: reports.filter((r) => r.status === 'dismissed').length,
    critical: reports.filter((r) => r.priority === 'critical').length,
    high: reports.filter((r) => r.priority === 'high').length,
  };
}

// Canned reasons for a suspend/ban action, written to admin_action_log for
// audit purposes -- every account_status change now requires one, see
// 20260726000000_enforce_account_status.sql.
//
// Module scope, not component scope: as a local it was rebuilt on every render
// and left the useCallback below with an incomplete dependency array.
const STATUS_CHANGE_REASONS: { label: string; value: string }[] = [
    { label: 'Spam', value: 'Spam' },
    { label: 'Harassment', value: 'Harassment' },
    { label: 'Fraud / Scam', value: 'Fraud / Scam' },
    { label: 'Inappropriate Content', value: 'Inappropriate Content' },
    { label: 'Guideline Violation', value: 'Guideline Violation' },
    { label: 'Other', value: 'Other' },
  ];

type Decision = 'reviewed' | 'resolved' | 'dismissed';

const DECISION_PROMPT: Record<Decision, { prompt: string; submit: string; placeholder: string }> = {
  reviewed: { prompt: 'Mark as reviewed (still deciding)', submit: 'Mark reviewed', placeholder: 'Optional: what you checked so far' },
  resolved: { prompt: 'Why is this resolved?', submit: 'Resolve', placeholder: 'e.g. Listing removed, poster warned' },
  dismissed: { prompt: 'Why dismiss it?', submit: 'Dismiss', placeholder: 'e.g. Not against the rules' },
};

export function ReportsQueue() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const sheet = useAdminSheet();
  const [reports, setReports] = useState<EnhancedReport[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // The report whose decision note is open, and which decision.
  const [deciding, setDeciding] = useState<{ id: string; decision: Decision } | null>(null);

  // Filter states
  const [statusFilter, setStatusFilter] = useState<FilterStatus>('pending');
  const [priorityFilter, setPriorityFilter] = useState<'all' | 'low' | 'medium' | 'high' | 'critical'>('all');
  const [sortBy, setSortBy] = useState<SortOption>('priority');

  // Stats for the header
  const [stats, setStats] = useState<ReportStats>({
    pending: 0,
    reviewed: 0,
    resolved: 0,
    dismissed: 0,
    critical: 0,
    high: 0,
  });

  const fetchReports = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await reportService.getAllReports({
        status: statusFilter === 'all' ? undefined : statusFilter,
      });

      if (result.success && result.reports) {
        // Enhance reports with priority calculation
        const enhanced: EnhancedReport[] = result.reports.map((r: any) => ({
          ...r,
          priority: calculatePriority(r.reason, r.created_at),
        }));
        setReports(enhanced);
        setStats(calculateStatsFromReports(enhanced));
      } else {
        setReports([]);
        setStats(calculateStatsFromReports([]));
        setError(result.error || 'Failed to load reports');
      }
    } catch (err) {
      console.error('Error fetching reports:', err);
      setReports([]);
      setStats(calculateStatsFromReports([]));
      setError(err instanceof Error ? err.message : 'Failed to load reports');
    } finally {
      setIsLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    fetchReports();
  }, [fetchReports]);

  // Filter and sort reports
  const filteredReports = useMemo(() => {
    let result = [...reports];

    // Apply status filter
    if (statusFilter !== 'all') {
      result = result.filter((r) => r.status === statusFilter);
    }

    // Apply priority filter
    if (priorityFilter !== 'all') {
      result = result.filter((r) => r.priority === priorityFilter);
    }

    // Apply search filter
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      result = result.filter(
        (r) =>
          r.details?.toLowerCase().includes(query) ||
          r.content_id.toLowerCase().includes(query) ||
          r.reporter_name?.toLowerCase().includes(query) ||
          r.reason.toLowerCase().includes(query)
      );
    }

    // Apply sorting
    result.sort((a, b) => {
      if (sortBy === 'priority') {
        const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
        return priorityOrder[a.priority] - priorityOrder[b.priority];
      }
      if (sortBy === 'oldest') {
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      }
      // newest (default)
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    return result;
  }, [reports, statusFilter, priorityFilter, searchQuery, sortBy]);

  const handleUpdateStatus = useCallback(
    async (
      reportId: string,
      status: Decision,
      { quiet = false, note }: { quiet?: boolean; note?: string } = {}
    ): Promise<boolean> => {
      // Haptic feedback
      if (Platform.OS !== 'web') {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }

      try {
        const result = await reportService.decideReport(reportId, status, note);
        if (result.success) {
          // The server recorded the decision under this admin's name.
          setReports((prev) =>
            prev.map((r) =>
              r.id === reportId
                ? {
                    ...r,
                    status,
                    reviewed_at: result.reviewedAt ?? new Date().toISOString(),
                    reviewer_name: 'you',
                    resolution_notes: note?.trim() || r.resolution_notes,
                  }
                : r
            )
          );
          if (!quiet) {
            sheet.notify({
              tone: 'success',
              title: result.unchanged ? 'Already decided that way' : `Report marked as ${status}`,
              message: result.unchanged ? undefined : 'Recorded with your name in the Audit Log.',
            });
          }
          return true;
        }
        sheet.notify({
          tone: 'error',
          title: "Couldn't update the report",
          message: result.error || 'The report status was not changed.',
        });
        return false;
      } catch (err) {
        console.error('Error updating report:', err);
        sheet.notify({
          tone: 'error',
          title: "Couldn't update the report",
          message: errorMessage(err, 'An error occurred while updating the report.'),
        });
        return false;
      }
    },
    [sheet]
  );

  // Handle suspend/ban user actions: choose a reason, then confirm a sheet
  // that names the account and the state it ends in.
  const handleUserAction = useCallback(
    async (userId: string, action: 'suspend' | 'ban', reportId: string) => {
      if (Platform.OS !== 'web') {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
      }

      const actionLabel = action === 'suspend' ? 'Suspend' : 'Ban';
      const statusValue = action === 'suspend' ? 'suspended' : 'banned';

      // Name the target. The report only carries the account id, so read the
      // profile; if that read fails, say so rather than show a bare id as if
      // it were a name.
      let who = userId;
      let currentStatus = "couldn't check";
      try {
        const profile = await adminDataClient.fetchAdminUserById(userId);
        if (profile) {
          who = `@${profile.username}`;
          currentStatus = profile.status;
        } else {
          who = `${userId} (account not found)`;
          currentStatus = 'unknown';
        }
      } catch {
        who = `${userId} (couldn't check name)`;
      }
      const target = [
        { label: 'Account', value: who },
        { label: 'Now', value: currentStatus },
        { label: 'Becomes', value: action === 'suspend' ? 'Suspended' : 'Banned', tone: 'danger' as const },
        { label: 'Report', value: 'Marked resolved' },
      ];

      const reason = await sheet.choose<string>({
        title: `${actionLabel} this account?`,
        body: 'Choose the reason. It is written to the admin audit log.',
        target,
        options: STATUS_CHANGE_REASONS.map(({ label, value }) => ({ label, value })),
      });
      if (reason == null) return;

      const ok = await sheet.confirm({
        title: `${actionLabel} ${who}?`,
        body:
          action === 'suspend'
            ? 'They stay suspended until an admin restores the account.'
            : 'They are banned until an admin restores the account.',
        target: [...target, { label: 'Reason', value: reason }],
        confirmLabel: actionLabel,
        destructive: true,
        typedPhrase: action === 'ban' ? 'BAN' : undefined,
      });
      if (!ok) return;

      let notified = false;
      try {
        // Goes through the service-role admin-profiles Edge Function,
        // which writes profiles.account_status. A raw anon-key update
        // here would fail: profiles has no `status`/`suspended_until`
        // columns, and its UPDATE RLS policy is `auth.uid() = id`
        // with no admin bypass.
        const result = await adminDataClient.updateUserStatus(userId, statusValue as 'suspended' | 'banned', reason);
        notified = result.notified;
      } catch (err) {
        console.error(`Error ${action}ing user:`, err);
        sheet.notify({
          tone: 'error',
          title: `Couldn't ${action} the account`,
          message: errorMessage(err, `An error occurred while trying to ${action} the account.`),
        });
        return;
      }

      // Also resolve the report, with the action as its note.
      const resolved = await handleUpdateStatus(reportId, 'resolved', {
        quiet: true,
        note: `${action === 'suspend' ? 'Suspended' : 'Banned'} the account: ${reason}`,
      });
      // Say they were told only when the notice was actually written (COM-01).
      const done = `${who} ${action === 'suspend' ? 'suspended' : 'banned'}`;
      const told = notified ? 'They were sent a notice.' : 'They could not be notified.';
      if (resolved) {
        sheet.notify({
          tone: notified ? 'success' : 'warning',
          title: done,
          message: `${told} The report is marked resolved.`,
        });
      } else {
        sheet.notify({
          tone: 'warning',
          title: `${done}, report not updated`,
          message: `${told} The account status changed, but the report could not be marked resolved. Resolve it again.`,
        });
      }
    },
    [handleUpdateStatus, sheet]
  );

  const showActionSheet = useCallback(
    async (report: EnhancedReport) => {
      if (Platform.OS !== 'web') {
        Haptics.selectionAsync();
      }

      // Every option is reachable. On Android the old alert showed only the
      // first three, so Suspend, Ban and Dismiss were lost (UX-04).
      const options: ChoiceOption<ReportAction>[] = [];
      if (report.content_type === 'bounty' || report.content_type === 'profile') {
        options.push({ value: 'view', label: 'View content' });
      }
      options.push(
        { value: 'reviewed', label: 'Mark as reviewed' },
        { value: 'resolved', label: 'Resolve' }
      );
      if (report.content_type === 'profile') {
        options.push(
          { value: 'suspend', label: 'Suspend account', description: 'Until an admin restores it', destructive: true },
          { value: 'ban', label: 'Ban account', destructive: true }
        );
      }
      options.push({ value: 'dismissed', label: 'Dismiss report', destructive: true });

      const choice = await sheet.choose<ReportAction>({
        title: 'Report actions',
        body: `What do you want to do with this ${report.content_type} report?`,
        target: [
          { label: 'Reason', value: report.reason },
          { label: 'Reported by', value: report.reporter_name || report.reporter_id },
          { label: 'Content', value: report.content_id, mono: true },
          { label: 'Status', value: report.status },
        ],
        options,
      });

      switch (choice) {
        case 'view':
          // Navigate to the reported content using ROUTES constants
          if (report.content_type === 'bounty') {
            router.push(ROUTES.ADMIN.BOUNTY_DETAIL(report.content_id));
          } else if (report.content_type === 'profile') {
            router.push(ROUTES.ADMIN.USER_DETAIL(report.content_id));
          }
          return;
        case 'reviewed':
        case 'resolved':
        case 'dismissed':
          // Open the note field on the card; the decision is saved from there.
          setDeciding({ id: report.id, decision: choice });
          return;
        case 'suspend':
        case 'ban':
          await handleUserAction(report.content_id, choice, report.id);
          return;
        default:
          return; // cancelled
      }
    },
    [router, handleUserAction, sheet]
  );

  // Icon and color helpers
  const getContentTypeIcon = (type: string): keyof typeof MaterialIcons.glyphMap => {
    switch (type) {
      case 'bounty':
        return 'work';
      case 'profile':
        return 'person';
      case 'message':
        return 'message';
      default:
        return 'help-outline';
    }
  };

  const getPriorityConfig = (priority: string) => {
    switch (priority) {
      case 'critical':
        return { color: theme.error, bg: 'rgba(220,38,38,0.15)', icon: 'error' };
      case 'high':
        return { color: theme.cancelled, bg: 'rgba(249,115,22,0.15)', icon: 'warning' };
      case 'medium':
        return { color: theme.warning, bg: 'rgba(251,191,36,0.15)', icon: 'info' };
      case 'low':
        return { color: theme.success, bg: 'rgba(0,142,42,0.15)', icon: 'check-circle' };
      default:
        return { color: theme.primaryLight, bg: 'rgba(167,243,208,0.15)', icon: 'help' };
    }
  };

  const getReasonConfig = (reason: string) => {
    switch (reason) {
      case 'fraud':
        return { color: theme.error, label: 'Fraud' };
      case 'harassment':
        return { color: theme.error, label: 'Harassment' };
      case 'inappropriate':
        return { color: theme.cancelled, label: 'Inappropriate' };
      case 'spam':
        return { color: theme.warning, label: 'Spam' };
      default:
        return { color: theme.primaryLight, label: reason };
    }
  };

  const formatTimeAgo = (dateString: string) => {
    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString();
  };

  // Segmented control for status filter (Apple HIG style)
  const StatusSegmentedControl = () => (
    <View style={styles.segmentedContainer}>
      <View style={styles.segmentedControl}>
        {(['pending', 'all', 'reviewed', 'resolved'] as FilterStatus[]).map((status) => (
          <TouchableOpacity
            key={status}
            style={[
              styles.segmentButton,
              statusFilter === status && styles.segmentButtonActive,
            ]}
            onPress={() => {
              if (Platform.OS !== 'web') {
                Haptics.selectionAsync();
              }
              setStatusFilter(status);
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: statusFilter === status }}
            accessibilityLabel={`Filter by ${status} reports`}
          >
            <Text
              style={[
                styles.segmentButtonText,
                statusFilter === status && styles.segmentButtonTextActive,
              ]}
            >
              {status.charAt(0).toUpperCase() + status.slice(1)}
            </Text>
            {status === 'pending' && stats.pending > 0 && (
              <View style={styles.badgeContainer}>
                <Text style={styles.badgeText}>{stats.pending}</Text>
              </View>
            )}
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );

  // Stats summary bar
  const StatsSummary = () => (
    <View style={styles.statsContainer}>
      <View style={styles.statsRow}>
        {stats.critical > 0 && (
          <View style={[styles.statBadge, { backgroundColor: withAlpha(theme.error, 0.15) }]}>
            <MaterialIcons name="error" size={14} color={theme.error} />
            <Text style={[styles.statBadgeText, { color: theme.error }]}>
              {stats.critical} Critical
            </Text>
          </View>
        )}
        {stats.high > 0 && (
          <View style={[styles.statBadge, { backgroundColor: withAlpha(theme.cancelled, 0.15) }]}>
            <MaterialIcons name="warning" size={14} color={theme.cancelled} />
            <Text style={[styles.statBadgeText, { color: theme.cancelled }]}>
              {stats.high} High
            </Text>
          </View>
        )}
        <View style={[styles.statBadge, { backgroundColor: withAlpha(theme.primary, 0.15) }]}>
          <MaterialIcons name="pending" size={14} color={theme.success} />
          <Text style={[styles.statBadgeText, { color: theme.success }]}>
            {stats.pending} Pending
          </Text>
        </View>
      </View>
    </View>
  );

  // Search bar
  const SearchBar = () => (
    <View style={styles.searchContainer}>
      <View style={styles.searchInputWrapper}>
        <MaterialIcons name="search" size={20} color={theme.textDisabled} />
        <TextInput
          style={styles.searchInput}
          placeholder="Search reports..."
          placeholderTextColor={theme.textDisabled}
          value={searchQuery}
          onChangeText={setSearchQuery}
          returnKeyType="search"
          accessibilityLabel="Search reports"
        />
        {searchQuery.length > 0 && (
          <TouchableOpacity
            onPress={() => setSearchQuery('')}
            accessibilityLabel="Clear search"
          >
            <MaterialIcons name="close" size={18} color={theme.textDisabled} />
          </TouchableOpacity>
        )}
      </View>
      <View style={styles.actionsRow}>
        <TouchableOpacity
          style={styles.sortButton}
          onPress={() => {
            if (Platform.OS !== 'web') {
              Haptics.selectionAsync();
            }
            // Cycle through sort options
            const options: SortOption[] = ['priority', 'newest', 'oldest'];
            const currentIndex = options.indexOf(sortBy);
            setSortBy(options[(currentIndex + 1) % options.length]);
          }}
          accessibilityLabel={`Sort by ${sortBy}`}
        >
          <MaterialIcons name="sort" size={20} color={theme.primaryLight} />
          <Text style={styles.sortButtonText}>
            {sortBy === 'priority' ? 'Priority' : sortBy === 'newest' ? 'Newest' : 'Oldest'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.sortButton, styles.priorityButton]}
          onPress={() => {
            if (Platform.OS !== 'web') Haptics.selectionAsync();
            const options = ['all', 'critical', 'high', 'medium', 'low'] as const;
            type PriorityFilterOption = (typeof options)[number];
            const currentIndex = options.indexOf(priorityFilter as PriorityFilterOption);
            setPriorityFilter(options[(currentIndex + 1) % options.length]);
          }}
          accessibilityLabel={`Filter by priority ${priorityFilter}`}
        >
          <MaterialIcons name="filter-list" size={20} color={theme.primaryLight} />
          <Text style={styles.sortButtonText}>{priorityFilter === 'all' ? 'All' : priorityFilter.charAt(0).toUpperCase() + priorityFilter.slice(1)}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );


  // Report card component
  const renderReportCard = ({ item: report }: { item: EnhancedReport }) => {
    const priorityConfig = getPriorityConfig(report.priority);
    const reasonConfig = getReasonConfig(report.reason);

    return (
      <TouchableOpacity
        activeOpacity={0.7}
        onPress={() => showActionSheet(report)}
        onLongPress={() => {
          if (Platform.OS !== 'web') {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          }
          showActionSheet(report);
        }}
        accessibilityRole="button"
        accessibilityLabel={`${report.priority} priority ${report.content_type} report for ${report.reason}. ${formatTimeAgo(report.created_at)}`}
      >
        <AdminCard>
          <View style={styles.reportCard}>
            {/* Priority indicator bar */}
            <View
              style={[styles.priorityBar, { backgroundColor: priorityConfig.color }]}
            />

            {/* Header row */}
            <View style={styles.reportHeader}>
              <View style={styles.reportHeaderLeft}>
                <View
                  style={[
                    styles.contentTypeIcon,
                    { backgroundColor: theme.border },
                  ]}
                >
                  <MaterialIcons
                    name={getContentTypeIcon(report.content_type)}
                    size={18}
                    color={theme.primary}
                  />
                </View>
                <View>
                  <Text style={styles.reportContentType}>
                    {report.content_type.charAt(0).toUpperCase() +
                      report.content_type.slice(1)}
                  </Text>
                  <Text style={styles.reportTime}>
                    {formatTimeAgo(report.created_at)}
                  </Text>
                </View>
              </View>
              <View style={styles.reportHeaderRight}>
                <View
                  style={[styles.priorityBadge, { backgroundColor: priorityConfig.bg }]}
                >
                  <MaterialIcons
                    name={priorityConfig.icon as any}
                    size={12}
                    color={priorityConfig.color}
                  />
                  <Text style={[styles.priorityText, { color: priorityConfig.color }]}>
                    {report.priority.toUpperCase()}
                  </Text>
                </View>
              </View>
            </View>

            {/* Reason badge */}
            <View style={styles.reasonRow}>
              <View
                style={[
                  styles.reasonBadge,
                  { backgroundColor: reasonConfig.color + '20' },
                ]}
              >
                <Text style={[styles.reasonText, { color: reasonConfig.color }]}>
                  {reasonConfig.label}
                </Text>
              </View>
              {report.reporter_name && (
                <Text style={styles.reporterName}>by {report.reporter_name}</Text>
              )}
            </View>

            {/* Details */}
            {report.details && (
              <Text style={styles.reportDetails} numberOfLines={3}>
                {report.details}
              </Text>
            )}

            {/* Decision note, inline. Required to resolve or dismiss. */}
            {deciding?.id === report.id ? (
              <ReasonForm
                prompt={DECISION_PROMPT[deciding.decision].prompt}
                placeholder={DECISION_PROMPT[deciding.decision].placeholder}
                submitLabel={DECISION_PROMPT[deciding.decision].submit}
                required={deciding.decision !== 'reviewed'}
                maxLength={1000}
                icon={deciding.decision === 'dismissed' ? 'close' : deciding.decision === 'resolved' ? 'check-circle' : 'visibility'}
                tone={deciding.decision === 'dismissed' ? 'danger' : deciding.decision === 'resolved' ? 'success' : 'default'}
                onSubmit={async (note) => {
                  const ok = await handleUpdateStatus(report.id, deciding.decision, { note });
                  if (!ok) throw new Error('not saved');
                  setDeciding(null);
                }}
                onCancel={() => setDeciding(null)}
              />
            ) : null}

            {/* Quick actions for pending reports */}
            {report.status === 'pending' && deciding?.id !== report.id && (
              <View style={styles.quickActions}>
                <TouchableOpacity
                  style={[styles.quickActionButton, styles.reviewAction]}
                  onPress={() => setDeciding({ id: report.id, decision: 'reviewed' })}
                  accessibilityLabel="Mark as reviewed"
                >
                  <MaterialIcons name="visibility" size={16} color={theme.info} />
                  <Text style={styles.reviewActionText}>Review</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.quickActionButton, styles.resolveAction]}
                  onPress={() => setDeciding({ id: report.id, decision: 'resolved' })}
                  accessibilityLabel="Resolve report"
                >
                  <MaterialIcons name="check-circle" size={16} color={theme.success} />
                  <Text style={styles.resolveActionText}>Resolve</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.quickActionButton, styles.dismissAction]}
                  onPress={() => setDeciding({ id: report.id, decision: 'dismissed' })}
                  accessibilityLabel="Dismiss report"
                >
                  <MaterialIcons name="close" size={16} color={theme.error} />
                  <Text style={styles.dismissActionText}>Dismiss</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Who decided, when and why (reviewed_by since 20261211150300). */}
            {report.status !== 'pending' && (
              <View style={styles.resolutionInfo}>
                <MaterialIcons
                  name={report.status === 'dismissed' ? 'close' : report.status === 'resolved' ? 'check-circle' : 'visibility'}
                  size={14}
                  color={report.status === 'dismissed' ? theme.textSecondary : theme.success}
                />
                <Text style={styles.resolutionText}>
                  {report.status.charAt(0).toUpperCase() + report.status.slice(1)}
                  {report.reviewer_name
                    ? ` by ${report.reviewer_name === 'you' ? 'you' : `@${report.reviewer_name}`}`
                    : report.reviewed_by
                      ? ' by an admin'
                      : ' (who decided was not recorded)'}
                  {report.reviewed_at ? ` · ${formatTimeAgo(report.reviewed_at)}` : ''}
                  {report.resolution_notes ? ` · “${report.resolution_notes}”` : ''}
                </Text>
              </View>
            )}
          </View>
        </AdminCard>
      </TouchableOpacity>
    );
  };

  // Empty state
  const EmptyState = () => (
    <View style={styles.emptyContainer}>
      <View style={styles.emptyIconContainer}>
        <MaterialIcons
          name={statusFilter === 'pending' ? 'check-circle' : 'inbox'}
          size={64}
          color={theme.success}
        />
      </View>
      <Text style={styles.emptyTitle}>
        {statusFilter === 'pending' ? 'All Clear!' : 'No Reports Found'}
      </Text>
      <Text style={styles.emptySubtitle}>
        {statusFilter === 'pending'
          ? 'No reports need your attention right now.'
          : 'Try adjusting your filters to see more reports.'}
      </Text>
      {statusFilter !== 'all' && (
        <TouchableOpacity
          style={styles.viewAllButton}
          onPress={() => setStatusFilter('all')}
        >
          <Text style={styles.viewAllButtonText}>View All Reports</Text>
        </TouchableOpacity>
      )}
    </View>
  );

  if (error && reports.length === 0) {
    return (
      <View style={styles.container}>
        <View style={styles.errorContainer}>
          <MaterialIcons name="error-outline" size={48} color={theme.error} />
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity style={styles.retryButton} onPress={fetchReports}>
            <Text style={styles.retryButtonText}>Try Again</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>

      {/* Stats summary */}
      <StatsSummary />

      {/* Segmented control for status */}
      <StatusSegmentedControl />

      {/* Search and sort */}
      <SearchBar />

      {/* Reports list */}
      <FlatList
        data={filteredReports}
        renderItem={renderReportCard}
        keyExtractor={(item) => item.id}
        contentContainerStyle={[
          styles.listContent,
          { paddingBottom: insets.bottom + 16 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={isLoading}
            onRefresh={fetchReports}
            tintColor={theme.success}
            colors={[theme.success]}
          />
        }
        ListEmptyComponent={<EmptyState />}
        showsVerticalScrollIndicator={false}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
      />
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  headerAction: {
    padding: 6,
    borderRadius: 6,
    backgroundColor: theme.surfaceSecondary,
  },
  statsContainer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  statsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  statBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
  },
  statBadgeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  segmentedContainer: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  segmentedControl: {
    flexDirection: 'row',
    backgroundColor: 'rgba(0,0,0,0.2)',
    borderRadius: 10,
    padding: 3,
  },
  segmentButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  segmentButtonActive: {
    backgroundColor: theme.surface,
  },
  segmentButtonText: {
    fontSize: 13,
    fontWeight: '500',
    color: theme.textSecondary,
  },
  segmentButtonTextActive: {
    color: theme.text,
    fontWeight: '600',
  },
  badgeContainer: {
    backgroundColor: theme.error,
    borderRadius: 8,
    minWidth: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  searchContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 10,
  },
  searchInputWrapper: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.2)',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: theme.text,
  },
  sortButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: 'rgba(0,0,0,0.2)',
    borderRadius: 10,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  priorityButton: {
    marginLeft: 8,
  },
  sortButtonText: {
    fontSize: 13,
    color: theme.primaryLight,
    fontWeight: '500',
  },
  listContent: {
    padding: 16,
    gap: 12,
  },
  reportCard: {
    gap: 12,
    position: 'relative',
    overflow: 'hidden',
  },
  priorityBar: {
    position: 'absolute',
    left: -16,
    top: -16,
    bottom: -16,
    width: 4,
  },
  reportHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  reportHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  contentTypeIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reportContentType: {
    fontSize: 15,
    fontWeight: '600',
    color: theme.text,
  },
  reportTime: {
    fontSize: 12,
    color: theme.textDisabled,
    marginTop: 2,
  },
  reportHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  priorityBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  priorityText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  reasonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  reasonBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  reasonText: {
    fontSize: 12,
    fontWeight: '600',
  },
  reporterName: {
    fontSize: 12,
    color: theme.textDisabled,
  },
  reportDetails: {
    fontSize: 14,
    color: theme.textSecondary,
    lineHeight: 20,
  },
  quickActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  quickActionButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 10,
    borderRadius: 8,
  },
  reviewAction: {
    backgroundColor: withAlpha(theme.info, 0.15),
  },
  reviewActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.info,
  },
  resolveAction: {
    backgroundColor: withAlpha(theme.primary, 0.15),
  },
  resolveActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.success,
  },
  dismissAction: {
    backgroundColor: withAlpha(theme.error, 0.15),
  },
  dismissActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.error,
  },
  resolutionInfo: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    backgroundColor: withAlpha(theme.primary, 0.1),
    padding: 10,
    borderRadius: 8,
  },
  resolutionText: {
    flex: 1,
    fontSize: 13,
    color: theme.success,
    lineHeight: 18,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 64,
    paddingHorizontal: 32,
  },
  emptyIconContainer: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: withAlpha(theme.primary, 0.15),
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
  },
  emptyTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: theme.text,
    marginBottom: 8,
  },
  emptySubtitle: {
    fontSize: 15,
    color: theme.textSecondary,
    textAlign: 'center',
    lineHeight: 22,
  },
  viewAllButton: {
    marginTop: 20,
    paddingHorizontal: 24,
    paddingVertical: 12,
    backgroundColor: theme.primary,
    borderRadius: 10,
  },
  viewAllButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: theme.text,
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 32,
    gap: 16,
  },
  errorText: {
    fontSize: 15,
    color: theme.error,
    textAlign: 'center',
  },
  retryButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
    backgroundColor: theme.primary,
    borderRadius: 10,
    marginTop: 8,
  },
  retryButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: theme.text,
  },
});
