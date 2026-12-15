// components/admin/trust-safety/DisputesQueue.tsx — the Disputes tab of the
// Trust & Safety queue (UX-07), and the per-person dispute list that
// app/admin/disputes/index.tsx still serves for ?userId= links from the user
// page. `embedded` drops the screen header inside the queue.
import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AppTheme } from '../../../lib/themes/types';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    ActivityIndicator,
    RefreshControl,
    ScrollView,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
} from 'react-native';
import { AdminCard } from '../AdminCard';
import { AdminHeader } from '../AdminHeader';
import { errorMessage, useAdminSheet } from '../ConfirmSheet';
import { ROUTES } from '../../../lib/routes';
import { withAlpha } from '../../../lib/utils';
import { bountyService } from '../../../lib/services/bounty-service';
import { disputeService } from '../../../lib/services/dispute-service';
import type { BountyDispute } from '../../../lib/types';
import { getDisputeStatusColor, getDisputeStatusIcon } from '../../../lib/utils/dispute-helpers';

interface DisputeWithBounty extends BountyDispute {
  bountyTitle?: string;
  bountyAmount?: number;
}

export function DisputesQueue({ embedded = false }: { embedded?: boolean }) {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const router = useRouter();
  const sheet = useAdminSheet();
  const [disputes, setDisputes] = useState<DisputeWithBounty[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'open' | 'under_review' | 'resolved' | 'escalated'>('all');
  // ?userId= from a user page: every dispute that person is part of, open or
  // closed, instead of the open queue (UX-08).
  const params = useLocalSearchParams<{ userId?: string; userName?: string }>();
  const [userFilter, setUserFilter] = useState<{ id: string; name?: string } | null>(
    typeof params.userId === 'string' && params.userId
      ? { id: params.userId, name: typeof params.userName === 'string' ? params.userName : undefined }
      : null
  );

  const loadDisputes = useCallback(async () => {
    try {
      setError(null);
      const allDisputes = userFilter
        ? await disputeService.adminDisputesForUser(userFilter.id)
        : await disputeService.getAllActiveDisputes();
      
      // Fetch bounty details for each dispute
      const disputesWithBounties = await Promise.all(
        allDisputes.map(async (dispute) => {
          try {
            const bounty = await bountyService.getById(dispute.bountyId);
            return {
              ...dispute,
              bountyTitle: bounty?.title,
              bountyAmount: bounty?.amount,
            };
          } catch (err) {
            console.error(`Error fetching bounty ${dispute.bountyId}:`, err);
            return dispute;
          }
        })
      );

      setDisputes(disputesWithBounties);
    } catch (err) {
      console.error('Error loading disputes:', err);
      setError(userFilter ? "Couldn't check this person's disputes" : 'Failed to load disputes');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [userFilter]);

  useEffect(() => {
    loadDisputes();
  }, [loadDisputes]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    loadDisputes();
  }, [loadDisputes]);

  const handleDisputePress = (disputeId: string) => {
    router.push(ROUTES.ADMIN.DISPUTE_DETAIL(disputeId) as any);
  };

  const handleMarkUnderReview = async (disputeId: string) => {
    try {
      const success = await disputeService.updateDisputeStatus(disputeId, 'under_review');
      if (success) {
        sheet.notify({ tone: 'success', title: 'Marked under review' });
        loadDisputes();
      } else {
        sheet.notify({ tone: 'error', title: "Couldn't update the dispute", message: 'The status was not changed.' });
      }
    } catch (error) {
      console.error('Error updating dispute:', error);
      sheet.notify({
        tone: 'error',
        title: "Couldn't update the dispute",
        message: errorMessage(error, 'An unexpected error occurred.'),
      });
    }
  };

  const filteredDisputes = disputes.filter((dispute) => {
    if (filter === 'all') return true;
    if (filter === 'escalated') return !!(dispute as any).escalated;
    return dispute.status === filter;
  });

  const stats = {
    total: disputes.length,
    open: disputes.filter(d => d.status === 'open').length,
    underReview: disputes.filter(d => d.status === 'under_review').length,
    resolved: disputes.filter(d => d.status === 'resolved').length,
    escalated: disputes.filter((d: any) => !!d.escalated).length,
  };

  if (loading && !refreshing) {
    return (
      <View style={styles.container}>
        {embedded ? null : <AdminHeader title="Disputes" backFallback={ROUTES.ADMIN.TRUST_SAFETY_TAB('disputes')} />}
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={theme.primary} />
          <Text style={styles.loadingText}>Loading disputes...</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {embedded ? null : <AdminHeader title="Disputes" backFallback={ROUTES.ADMIN.TRUST_SAFETY_TAB('disputes')} />}
      
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={theme.primary}
          />
        }
      >
        {userFilter ? (
          <View style={styles.userFilterBanner}>
            <MaterialIcons name="person" size={18} color={theme.primary} />
            <Text style={{ flex: 1, fontSize: 13, color: theme.text }} numberOfLines={2}>
              Every dispute {userFilter.name ? `@${userFilter.name}` : 'this person'} is part of, open or closed
            </Text>
            <TouchableOpacity
              onPress={() => {
                setUserFilter(null);
                (router as unknown as { setParams?: (p: Record<string, string | undefined>) => void }).setParams?.({
                  userId: undefined,
                  userName: undefined,
                });
              }}
              accessibilityRole="button"
              accessibilityLabel="Show the open dispute queue"
            >
              <Text style={{ fontSize: 13, fontWeight: '600', color: theme.primary }}>Show the queue</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {/* Stats Overview */}
        <View style={styles.statsContainer}>
          <AdminCard>
            <View style={styles.statsGrid}>
              <View style={styles.statItem}>
                <Text style={styles.statValue}>{stats.total}</Text>
                <Text style={styles.statLabel}>Total</Text>
              </View>
              <View style={styles.statItem}>
                <Text style={[styles.statValue, { color: theme.warning }]}>
                  {stats.open}
                </Text>
                <Text style={styles.statLabel}>Open</Text>
              </View>
              <View style={styles.statItem}>
                <Text style={[styles.statValue, { color: theme.info }]}>
                  {stats.underReview}
                </Text>
                <Text style={styles.statLabel}>Reviewing</Text>
              </View>
              <View style={styles.statItem}>
                <Text style={[styles.statValue, { color: theme.success }]}>
                  {stats.resolved}
                </Text>
                <Text style={styles.statLabel}>Resolved</Text>
              </View>
            </View>
          </AdminCard>
        </View>

        {/* Filter Tabs */}
        <View style={styles.filterContainer}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {(['all', 'open', 'under_review', 'resolved', 'escalated'] as const).map((status) => (
              <TouchableOpacity
                key={status}
                onPress={() => setFilter(status)}
                style={[
                  styles.filterTab,
                  filter === status && styles.filterTabActive,
                ]}
              >
                <Text
                  style={[
                    styles.filterTabText,
                    filter === status && styles.filterTabTextActive,
                  ]}
                >
                  {status === 'all'
                    ? 'All'
                    : status === 'under_review'
                    ? 'Under Review'
                    : status === 'escalated'
                    ? 'Escalated'
                    : status.charAt(0).toUpperCase() + status.slice(1)}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>

        {/* Error Banner */}
        {error && (
          <View style={styles.errorBanner}>
            <MaterialIcons name="error-outline" size={20} color={theme.error} />
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity onPress={loadDisputes} style={styles.retryButton}>
              <Text style={styles.retryButtonText}>Retry</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Disputes List */}
        {filteredDisputes.length === 0 ? (
          <View style={styles.emptyContainer}>
            <MaterialIcons name="check-circle-outline" size={64} color={theme.textDisabled} />
            <Text style={styles.emptyTitle}>
              {filter === 'all' ? 'No disputes found' : `No ${filter.replace('_', ' ')} disputes`}
            </Text>
            <Text style={styles.emptySubtitle}>
              {filter === 'all'
                ? 'All disputes have been resolved'
                : 'There are no disputes in this category'}
            </Text>
          </View>
        ) : (
          <View style={styles.disputesList}>
            {filteredDisputes.map((dispute) => (
              <TouchableOpacity
                key={dispute.id}
                onPress={() => handleDisputePress(dispute.id)}
                style={styles.disputeCard}
              >
                <AdminCard>
                  {/* Header */}
                  <View style={styles.disputeHeader}>
                    <View style={styles.disputeHeaderLeft}>
                      <MaterialIcons
                        name={getDisputeStatusIcon(dispute.status) as any}
                        size={24}
                        color={getDisputeStatusColor(dispute.status)}
                      />
                      <View style={styles.disputeHeaderText}>
                        <Text style={styles.disputeTitle} numberOfLines={1}>
                          {dispute.bountyTitle || 'Unknown Bounty'}
                        </Text>
                        <Text style={styles.disputeSubtitle}>
                          {dispute.bountyAmount
                            ? `$${dispute.bountyAmount.toFixed(2)}`
                            : 'Amount N/A'}
                        </Text>
                      </View>
                    </View>
                    <View
                      style={[
                        styles.statusBadge,
                        { backgroundColor: getDisputeStatusColor(dispute.status) },
                      ]}
                    >
                      <Text style={styles.statusBadgeText}>
                        {dispute.status.replace('_', ' ').toUpperCase()}
                      </Text>
                    </View>
                  </View>

                  {/* Reason */}
                  <View style={styles.disputeContent}>
                    <Text style={styles.disputeReason} numberOfLines={3}>
                      {dispute.reason}
                    </Text>
                  </View>

                  {/* Meta Info */}
                  <View style={styles.disputeMeta}>
                    <View style={styles.metaItem}>
                      <MaterialIcons name="access-time" size={14} color={theme.textSecondary} />
                      <Text style={styles.metaText}>
                        {new Date(dispute.createdAt).toLocaleDateString()}
                      </Text>
                    </View>
                    {dispute.evidence && dispute.evidence.length > 0 && (
                      <View style={styles.metaItem}>
                        <MaterialIcons name="attach-file" size={14} color={theme.textSecondary} />
                        <Text style={styles.metaText}>
                          {dispute.evidence.length} evidence item{dispute.evidence.length !== 1 ? 's' : ''}
                        </Text>
                      </View>
                    )}
                  </View>

                  {/* Quick Actions */}
                  {dispute.status === 'open' && (
                    <View style={styles.quickActions}>
                      <TouchableOpacity
                        onPress={(e) => {
                          e.stopPropagation();
                          handleMarkUnderReview(dispute.id);
                        }}
                        style={styles.quickActionButton}
                      >
                        <MaterialIcons name="visibility" size={16} color={theme.text} />
                        <Text style={styles.quickActionText}>Mark Under Review</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </AdminCard>
              </TouchableOpacity>
            ))}
          </View>
        )}

        {/* Bottom Padding */}
        <View style={{ height: 40 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
  },
  loadingText: {
    color: theme.textSecondary,
    fontSize: 14,
  },
  statsContainer: {
    marginBottom: 16,
  },
  statsGrid: {
    flexDirection: 'row',
    justifyContent: 'space-around',
  },
  statItem: {
    alignItems: 'center',
  },
  statValue: {
    fontSize: 24,
    fontWeight: '700',
    color: theme.text,
    marginBottom: 4,
  },
  statLabel: {
    fontSize: 12,
    color: theme.textSecondary,
  },
  userFilterBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: withAlpha(theme.primary, 0.35),
    backgroundColor: withAlpha(theme.primary, 0.08),
  },
  filterContainer: {
    marginBottom: 16,
  },
  filterTab: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    marginRight: 8,
    borderRadius: 8,
    backgroundColor: theme.surfaceSecondary,
  },
  filterTabActive: {
    backgroundColor: theme.primary,
  },
  filterTabText: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.textSecondary,
  },
  filterTabTextActive: {
    color: theme.text,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(244,67,54,0.15)',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: 'rgba(244,67,54,0.4)',
    gap: 8,
  },
  errorText: {
    flex: 1,
    color: theme.error,
    fontSize: 13,
  },
  retryButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: theme.error,
    borderRadius: 4,
  },
  retryButtonText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: 32,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: theme.text,
    marginTop: 16,
    marginBottom: 8,
  },
  emptySubtitle: {
    fontSize: 14,
    color: theme.textSecondary,
    textAlign: 'center',
  },
  disputesList: {
    gap: 12,
  },
  disputeCard: {
    marginBottom: 0,
  },
  disputeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  disputeHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 12,
  },
  disputeHeaderText: {
    flex: 1,
  },
  disputeTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: theme.text,
    marginBottom: 2,
  },
  disputeSubtitle: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  disputeContent: {
    marginBottom: 12,
  },
  disputeReason: {
    fontSize: 14,
    color: theme.textSecondary,
    lineHeight: 20,
  },
  disputeMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  metaItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metaText: {
    fontSize: 12,
    color: theme.textSecondary,
  },
  quickActions: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  quickActionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.primary,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 6,
    gap: 6,
  },
  quickActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.text,
  },
});
