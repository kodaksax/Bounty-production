import { MaterialIcons } from "@expo/vector-icons";
import React, { useEffect, useState, useMemo } from 'react';
import {
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from 'react-native-safe-area-context';
import type { Bounty } from "lib/services/database.types";
import type { WalletTransaction } from "lib/types";
import { bountyService } from "lib/services/bounty-service";
import { userProfileService } from "lib/services/userProfile";
import { getCurrentUserId } from "lib/utils/data-utils";
import { useWallet } from "lib/wallet-context";
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { normalizeReadError } from '../lib/utils/read-error';
import type { AppError } from '../lib/utils/app-error';
import { ErrorState } from './ui/error-state';
import { JobRecordsSkeleton } from './ui/skeleton-loaders';
import { VerificationBadge, type VerificationLevel } from './ui/verification-badge';
import { SkeletonLine } from './ui/skeleton';

interface CounterpartyInfo {
  name: string;
  verificationStatus?: 'unverified' | 'pending' | 'verified' | 'rejected';
}

interface HistoryScreenProps {
  onBack: () => void;
}

export function HistoryScreen({ onBack }: HistoryScreenProps) {
  const [bounties, setBounties] = useState<Bounty[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [counterparties, setCounterparties] = useState<Record<string, CounterpartyInfo>>({});
  const { transactions } = useWallet();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const currentUserId = getCurrentUserId();

  // A pull-to-refresh never comes through here as `loading`: the list and its
  // own refresh indicator stay up.
  const loadHistory = async () => {
    try {
      // Load completed, archived, and deleted bounties for the current user
      const [completed, archived, deleted] = await Promise.all([
        bountyService.getAll({ userId: currentUserId, status: "completed", throwOnError: true }),
        bountyService.getAll({ userId: currentUserId, status: "archived", throwOnError: true }),
        bountyService.getAll({ userId: currentUserId, status: "deleted", throwOnError: true }),
      ]);
      const all = [...completed, ...archived, ...deleted].sort((a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
      setBounties(all);
      setLoadError(null);
      // The jobs are what this screen is for; the other person's name fills in
      // on its own line when it arrives.
      setLoading(false);

      // Fetch counterparty (whichever of poster/hunter isn't the current
      // user) profiles once up front so renderBountyItem can stay
      // synchronous — same userProfileService.getProfile pattern used in
      // my-posting-expandable.tsx.
      const counterpartyIds = Array.from(
        new Set(
          all
            .map((b) => (b.poster_id === currentUserId ? b.accepted_by : b.poster_id))
            .filter((id): id is string => !!id)
        )
      );
      const profiles = await Promise.all(
        counterpartyIds.map(async (id) => {
          try {
            const p = await userProfileService.getProfile(id);
            return [id, { name: p?.username || 'User', verificationStatus: p?.verificationStatus }] as const;
          } catch {
            return [id, { name: 'User' }] as const;
          }
        })
      );
      setCounterparties(Object.fromEntries(profiles));
    } catch (error) {
      console.error("Failed to load history:", error);
      setLoadError(normalizeReadError(error, { operation: 'history.load', workflow: 'bounty' }));
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadHistory();
    setRefreshing(false);
  };

  useEffect(() => {
    loadHistory();
  }, []);

  const renderBountyItem = ({ item }: { item: Bounty }) => (
    <View style={styles.item}>
      <View style={styles.itemHeader}>
        <View
          style={[
            styles.statusBadge,
            {
              backgroundColor:
                item.status === "completed" ? theme.completed : item.status === "archived" ? "#61656B" : theme.error, // deleted = red
            },
          ]}
        >
          <Text style={styles.statusText}>
            {item.status === "completed" 
              ? "COMPLETED" 
              : item.status === "archived"
              ? "ARCHIVED"
              : "DELETED"}
          </Text>
        </View>
        <Text style={styles.date}>
          {new Date(item.created_at).toLocaleDateString()}
        </Text>
      </View>

      <Text style={styles.itemTitle} numberOfLines={2}>
        {item.title}
      </Text>

      {(() => {
        const counterpartyId = item.poster_id === currentUserId ? item.accepted_by : item.poster_id;
        const counterparty = counterpartyId ? counterparties[counterpartyId] : undefined;
        if (!counterpartyId) return null;
        if (!counterparty) {
          // The name is on its way: hold its line.
          return (
            <View style={styles.counterpartyRow}>
              <SkeletonLine lineHeight={18} width={120} />
            </View>
          );
        }
        return (
          <View style={styles.counterpartyRow}>
            <Text style={styles.counterpartyText}>
              {item.poster_id === currentUserId ? 'Hunter: ' : 'Poster: '}
              {counterparty.name}
            </Text>
            {counterparty.verificationStatus && counterparty.verificationStatus !== 'unverified' && (
              <VerificationBadge
                status={counterparty.verificationStatus as VerificationLevel}
                size="small"
                showLabel={false}
                showExplanation={false}
              />
            )}
          </View>
        );
      })()}

      <Text style={styles.itemDescription} numberOfLines={2}>
        {item.description}
      </Text>

      <View style={styles.itemFooter}>
        {item.is_for_honor ? (
          <View style={styles.honorBadge}>
            <MaterialIcons name="favorite" size={12} color={theme.onPrimary} />
            <Text style={styles.honorText}>For Honor</Text>
          </View>
        ) : (
          <Text style={styles.amount}>${item.amount}</Text>
        )}
      </View>
    </View>
  );

  const renderTransactionItem = ({ item }: { item: WalletTransaction }) => (
    <View style={styles.item}>
      <View style={styles.itemHeader}>
        <Text style={styles.transactionType}>
          {item.type.toUpperCase().replace("_", " ")}
        </Text>
        <Text style={styles.date}>
          {new Date(item.createdAt).toLocaleDateString()}
        </Text>
      </View>

      <View style={styles.itemFooter}>
        <Text
          style={[
            styles.transactionAmount,
            item.type === "release" || item.type === "refund"
              ? styles.positiveAmount
              : styles.negativeAmount,
          ]}
        >
          {item.type === "release" || item.type === "refund" ? "+" : "-"}$
          {item.amount}
        </Text>
        {item.disputeStatus === "pending" && (
          <View style={styles.disputeBadge}>
            <MaterialIcons name="warning" size={12} color="#fff" />
            <Text style={styles.disputeText}>DISPUTE</Text>
          </View>
        )}
      </View>
    </View>
  );

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: theme.background }}>
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity accessibilityLabel="Go back" accessibilityRole="button" onPress={onBack} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>History</Text>
        <View style={{ width: 40 }} />
      </View>

      {loading ? (
        <View style={styles.list}>
          <JobRecordsSkeleton count={4} label="Loading your history" />
        </View>
      ) : (
        <FlatList
          data={bounties}
          renderItem={renderBountyItem}
          keyExtractor={(item) => `bounty-${item.id}`}
          removeClippedSubviews={true}
          maxToRenderPerBatch={5}
          windowSize={5}
          initialNumToRender={3}
          contentContainerStyle={styles.list}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={theme.primaryLight}
            />
          }
          ListEmptyComponent={loadError ? (
            <ErrorState
              error={loadError}
              title="We couldn't load your history"
              onRetry={() => {
                setLoading(true);
                void loadHistory();
              }}
            />
          ) : (
            <View style={styles.emptyContainer}>
              <MaterialIcons name="history" size={64} color="#1FAE4980" />
              <Text style={styles.emptyTitle}>No History Yet</Text>
              <Text style={styles.emptyText}>
                Your completed, archived, and deleted bounties will appear here
              </Text>
            </View>
          )}
        />
      )}
    </View>
    </SafeAreaView>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.background,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 16,
      borderBottomWidth: 1,
      borderBottomColor: theme.surfaceSecondary,
    },
    backButton: {
      padding: 4,
    },
    headerTitle: {
      fontSize: 20,
      fontWeight: "700",
      color: theme.text,
    },
    list: {
      padding: 16,
    },
    item: {
      backgroundColor: theme.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: theme.surfaceSecondary,
    },
    itemHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 12,
    },
    statusBadge: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 12,
    },
    statusText: {
      color: "#fff",
      fontSize: 12,
      fontWeight: "800",
      letterSpacing: 0.5,
    },
    date: {
      fontSize: 12,
      color: theme.textSecondary,
    },
    itemTitle: {
      fontSize: 16,
      fontWeight: "700",
      color: theme.text,
      marginBottom: 6,
    },
    counterpartyRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      marginBottom: 6,
    },
    counterpartyText: {
      fontSize: 13,
      color: theme.textSecondary,
    },
    itemDescription: {
      fontSize: 14,
      color: theme.textSecondary,
      lineHeight: 20,
      marginBottom: 12,
    },
    itemFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    amount: {
      fontSize: 18,
      fontWeight: "800",
      color: theme.warningText,
    },
    honorBadge: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "#929497",
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 4,
      gap: 4,
    },
    honorText: {
      color: theme.onPrimary,
      fontWeight: "800",
      fontSize: 12,
    },
    transactionType: {
      fontSize: 12,
      fontWeight: "700",
      color: theme.textSecondary,
    },
    transactionAmount: {
      fontSize: 18,
      fontWeight: "800",
    },
    positiveAmount: {
      color: theme.primaryLight,
    },
    negativeAmount: {
      color: theme.errorText,
    },
    disputeBadge: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: theme.error,
      borderRadius: 12,
      paddingHorizontal: 8,
      paddingVertical: 4,
      gap: 4,
    },
    disputeText: {
      color: "#fff",
      fontSize: 12,
      fontWeight: "800",
    },
    emptyContainer: {
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 64,
    },
    emptyTitle: {
      fontSize: 20,
      fontWeight: "700",
      color: theme.text,
      marginTop: 16,
      marginBottom: 8,
    },
    emptyText: {
      fontSize: 14,
      color: theme.textSecondary,
      textAlign: "center",
      paddingHorizontal: 32,
    },
  });
}
