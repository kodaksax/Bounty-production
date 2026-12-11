// app/admin/blocked-users.tsx - Admin Blocked Users Management
//
// Removing a block needs a reason and goes through admin_remove_block
// (20261211150400), which logs who did it and why (SEC-07). The direct
// admin DELETE policy is gone.
import { MaterialIcons } from '@expo/vector-icons';
import { withAlpha } from '../../components/admin/AdminUI';
import { useAppTheme } from '../../hooks/use-app-theme';
import type { AppTheme } from '../../lib/themes/types';
import React, { useEffect, useState, useMemo } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AdminCard } from '../../components/admin/AdminCard';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { errorMessage, useAdminSheet } from '../../components/admin/ConfirmSheet';
import { ReasonForm } from '../../components/admin/ReasonForm';
import { adminDataClient } from '../../lib/admin/adminDataClient';
import { ROUTES } from '../../lib/routes';
import { supabase } from '../../lib/supabase';

interface BlockedUserRelationship {
  blocker_id: string;
  blocked_id: string;
  created_at: string;
  blocker?: {
    id: string;
    username: string;
    avatar?: string;
  };
  blocked?: {
    id: string;
    username: string;
    avatar?: string;
  };
}

/**
 * Rows to load. Block relationships are reviewed case by case rather than
 * scrolled in bulk, so a bounded page with an explicit "showing N of M" is
 * more useful than an unbounded list that degrades as the platform grows.
 */
const BLOCK_LIST_LIMIT = 100;

export default function AdminBlockedUsersScreen() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [blocks, setBlocks] = useState<BlockedUserRelationship[]>([]);
  const [totalBlocks, setTotalBlocks] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [namesFailed, setNamesFailed] = useState(false);
  // The block whose "why?" field is open: `${blocker_id}-${blocked_id}`.
  const [unblocking, setUnblocking] = useState<string | null>(null);
  const sheet = useAdminSheet();

  const fetchBlockedUsers = async () => {
    setIsLoading(true);
    setError(null);
    try {
      // Bounded, with an exact count. Names come from public_profiles: an
      // embed of profiles is RLS-scoped to the admin's own row, so it showed
      // "Unknown User" for everyone else.
      const { data, error: fetchError, count } = await supabase
        .from('blocked_users')
        .select('blocker_id, blocked_id, created_at', { count: 'exact' })
        .order('created_at', { ascending: false })
        .limit(BLOCK_LIST_LIMIT);

      if (fetchError) {
        setError(fetchError.message);
        return;
      }
      const rows = (data || []) as BlockedUserRelationship[];
      const ids = Array.from(new Set(rows.flatMap((r) => [r.blocker_id, r.blocked_id])));
      let names: Map<string, string> | null = new Map();
      if (ids.length > 0) {
        const { data: people, error: namesError } = await supabase
          .from('public_profiles')
          .select('id, username')
          .in('id', ids);
        if (namesError) names = null;
        else for (const p of (people ?? []) as { id: string; username: string | null }[]) {
          if (p.username) names.set(String(p.id), p.username);
        }
      }
      const label = (id: string) =>
        names == null ? undefined : names.get(id) ? { id, username: names.get(id) as string } : undefined;
      setNamesFailed(names == null);
      setBlocks(rows.map((r) => ({ ...r, blocker: label(r.blocker_id), blocked: label(r.blocked_id) })));
      setTotalBlocks(count ?? rows.length);
    } catch (err) {
      console.error('Error fetching blocked users:', err);
      setError('An error occurred while loading blocked users');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchBlockedUsers();
  }, []);

  const nameOf = (person: BlockedUserRelationship['blocker']) =>
    person?.username ? `@${person.username}` : namesFailed ? "couldn't check name" : 'Deleted or unnamed account';

  // admin_remove_block: a reason is required and the removal is logged with
  // the admin's name. Throws on failure so the reason field keeps its text.
  const handleUnblock = async (block: BlockedUserRelationship, reason: string) => {
    const blockerName = nameOf(block.blocker);
    const blockedName = nameOf(block.blocked);
    try {
      const { removed } = await adminDataClient.removeBlock(block.blocker_id, block.blocked_id, reason);
      setUnblocking(null);
      if (removed) {
        sheet.notify({
          tone: 'success',
          title: 'Block removed',
          message: `${blockerName} no longer blocks ${blockedName}. Recorded in the Audit Log.`,
        });
      } else {
        sheet.notify({ tone: 'info', title: 'Nothing to remove', message: 'That block was already gone.' });
      }
      fetchBlockedUsers();
    } catch (err) {
      console.error('Error removing block:', err);
      sheet.notify({
        tone: 'error',
        title: "Couldn't remove the block",
        message: errorMessage(err, 'An error occurred while removing the block.'),
      });
      throw err;
    }
  };

  if (error && blocks.length === 0) {
    return (
      <View style={styles.container}>
        <AdminHeader title="Blocked Users" backFallback={ROUTES.ADMIN.INDEX} />
        <View style={styles.errorContainer}>
          <MaterialIcons name="error-outline" size={48} color={theme.error} />
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity style={styles.retryButton} onPress={fetchBlockedUsers}>
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <AdminHeader title="Blocked Users" backFallback={ROUTES.ADMIN.INDEX} />

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={isLoading} onRefresh={fetchBlockedUsers} tintColor={theme.success} />
        }
      >
        {isLoading && blocks.length === 0 ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={theme.success} />
            <Text style={styles.loadingText}>Loading blocked users...</Text>
          </View>
        ) : blocks.length === 0 ? (
          <View style={styles.emptyContainer}>
            <MaterialIcons name="check-circle" size={64} color={theme.success} />
            <Text style={styles.emptyText}>No Blocked Users</Text>
            <Text style={styles.emptySubtext}>
              There are currently no active block relationships in the system.
            </Text>
          </View>
        ) : (
          blocks.map((block) => (
            <AdminCard key={`${block.blocker_id}-${block.blocked_id}`}>
              <View style={styles.blockCard}>
                {/* Blocker Info */}
                <View style={styles.userSection}>
                  <Text style={styles.sectionLabel}>Blocker</Text>
                  <View style={styles.userInfo}>
                    <MaterialIcons name="person" size={20} color={theme.primaryLight} />
                    <Text style={styles.username}>{nameOf(block.blocker)}</Text>
                  </View>
                </View>

                {/* Blocked Icon */}
                <View style={styles.iconSection}>
                  <MaterialIcons name="block" size={32} color={theme.error} />
                </View>

                {/* Blocked Info */}
                <View style={styles.userSection}>
                  <Text style={styles.sectionLabel}>Blocked</Text>
                  <View style={styles.userInfo}>
                    <MaterialIcons name="person" size={20} color={theme.primaryLight} />
                    <Text style={styles.username}>{nameOf(block.blocked)}</Text>
                  </View>
                </View>

                {/* Date */}
                <View style={styles.dateSection}>
                  <Text style={styles.dateLabel}>Blocked on:</Text>
                  <Text style={styles.dateValue}>
                    {new Date(block.created_at).toLocaleDateString()} at{' '}
                    {new Date(block.created_at).toLocaleTimeString()}
                  </Text>
                </View>

                {/* Action: a reason is required and logged (SEC-07). */}
                {unblocking === `${block.blocker_id}-${block.blocked_id}` ? (
                  <ReasonForm
                    prompt={`Why remove this block? ${nameOf(block.blocker)} will be able to see and contact ${nameOf(block.blocked)} again.`}
                    placeholder="e.g. Blocked by mistake, they asked us by email"
                    submitLabel="Remove block"
                    busyLabel="Removing…"
                    icon="link-off"
                    tone="danger"
                    onSubmit={(reason) => handleUnblock(block, reason)}
                    onCancel={() => setUnblocking(null)}
                  />
                ) : (
                  <TouchableOpacity
                    style={styles.unblockButton}
                    onPress={() => setUnblocking(`${block.blocker_id}-${block.blocked_id}`)}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove the block ${nameOf(block.blocker)} placed on ${nameOf(block.blocked)}`}
                  >
                    <MaterialIcons name="check" size={16} color={theme.success} />
                    <Text style={styles.unblockButtonText}>Remove Block</Text>
                  </TouchableOpacity>
                )}
              </View>
            </AdminCard>
          ))
        )}

        {/* Says plainly when the list is truncated, so an operator is never
            left assuming they are looking at everything. */}
        {blocks.length > 0 && (
          <Text style={styles.listFooterText}>
            {totalBlocks > blocks.length
              ? `Showing the ${blocks.length} most recent of ${totalBlocks.toLocaleString()} block relationships.`
              : `Showing all ${blocks.length.toLocaleString()} block relationship${blocks.length === 1 ? '' : 's'}.`}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    listFooterText: {
      fontSize: 12,
      color: theme.textSecondary,
      textAlign: 'center',
      paddingVertical: 16,
    },
  container: {
    flex: 1,
    backgroundColor: theme.primary, // emerald-600
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 12,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 48,
  },
  loadingText: {
    marginTop: 12,
    fontSize: 16,
    color: theme.primaryLight,
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  errorText: {
    fontSize: 16,
    color: theme.error,
    textAlign: 'center',
    marginTop: 16,
    marginBottom: 24,
  },
  retryButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
    backgroundColor: theme.success,
    borderRadius: 8,
  },
  retryButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: theme.primaryLight,
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 48,
  },
  emptyText: {
    fontSize: 18,
    fontWeight: '600',
    color: 'white',
    marginTop: 16,
  },
  emptySubtext: {
    fontSize: 14,
    color: theme.primaryLight,
    textAlign: 'center',
    marginTop: 8,
    paddingHorizontal: 32,
  },
  blockCard: {
    gap: 12,
  },
  userSection: {
    gap: 4,
  },
  sectionLabel: {
    fontSize: 12,
    color: theme.primaryLight,
    fontWeight: '500',
    textTransform: 'uppercase',
  },
  userInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  username: {
    fontSize: 16,
    color: 'white',
    fontWeight: '500',
  },
  iconSection: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  dateSection: {
    gap: 4,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: theme.primary,
  },
  dateLabel: {
    fontSize: 12,
    color: theme.primaryLight,
    fontWeight: '500',
  },
  dateValue: {
    fontSize: 14,
    color: 'white',
  },
  unblockButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    backgroundColor: withAlpha(theme.success, 0.125),
    borderRadius: 8,
    marginTop: 8,
  },
  unblockButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.success,
  },
});
