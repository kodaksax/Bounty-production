"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { format } from "date-fns"
import { useWallet } from "lib/wallet-context"
import { useAuthContext } from "../hooks/use-auth-context"
import { useCallback, useEffect, useMemo, useState } from "react"
import { FlatList, RefreshControl, ScrollView, Text, TouchableOpacity, View, StyleSheet } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useAppThemeContext } from "../lib/themes/AppThemeContext"
import type { AppTheme } from "../lib/themes/types"
import { formatCurrency } from "../lib/utils"
import { PayoutHistorySection } from "./payout-history-section"
import { TransactionDetailModal } from "./transaction-detail-modal"
import { BrandingLogo } from "./ui/branding-logo"
import { EmptyState } from "./ui/empty-state"
import { TransactionsListSkeleton } from "./ui/skeleton-loaders"
import { describeSettlement, type SettlementState } from "../lib/utils/settlement-vocabulary"
import { withAlpha } from '../lib/utils';

// Constants for transaction display
const DEFAULT_TITLE = 'Transaction'

function getSettlementSummary(transaction: Transaction) {
  if (transaction.details.settlementLabel) {
    return {
      label: transaction.details.settlementLabel,
      tone: transaction.details.settlementTone ?? 'neutral',
    }
  }

  const described = describeSettlement(
    transaction.type,
    transaction.details.settlementState ?? 'ledger_only'
  )

  return {
    label: described.label,
    tone: described.tone,
  }
}

export interface Transaction {
  id: string
  type: "deposit" | "withdrawal" | "bounty_posted" | "bounty_completed" | "bounty_received" | "escrow" | "release" | "refund"
  amount: number
  date: Date
  details: {
    title?: string
    method?: string
    status?: string
    counterparty?: string
    bounty_id?: number
    /**
     * What Stripe can prove about this row, from GET /wallet/transactions.
     * Absent on rows cached before ADR 0001 shipped — treat undefined as
     * "unknown", never as settled.
     */
    settlementState?: SettlementState
    settlementLabel?: string
    settlementDetail?: string
    settlementTone?: "neutral" | "pending" | "success"
  }
  // Optional runtime-only fields for UI badges
  escrowStatus?: string
  disputeStatus?: "none" | "pending" | "resolved"
}

export function TransactionHistoryScreen({ onBack }: { onBack: () => void }) {
  const insets = useSafeAreaInsets()
  // Local view of transactions (sourced from wallet context for now)
  const { transactions: walletTransactions, refresh, refreshFromApi, isLoading: walletLoading, syncFailed, awaitingFirstSync } = useWallet()
  const { session } = useAuthContext()
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [activeFilter, setActiveFilter] = useState<"all" | "deposits" | "withdrawals" | "bounties">("all")
  const [selectedTransaction, setSelectedTransaction] = useState<Transaction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { theme } = useAppThemeContext()
  const s = useMemo(() => makeStyles(theme), [theme])

  // Filter and sort transactions
  const filteredTransactions = useMemo(() => {
    let filtered = walletTransactions as Transaction[]
    if (activeFilter === 'deposits') filtered = filtered.filter(t => t.type === 'deposit')
    else if (activeFilter === 'withdrawals') filtered = filtered.filter(t => t.type === 'withdrawal')
    else if (activeFilter === 'bounties') filtered = filtered.filter(t => t.type.startsWith('bounty_') || t.type === 'escrow' || t.type === 'release' || t.type === 'refund')

    // Sort newest first
    return [...filtered].sort((a, b) => b.date.getTime() - a.date.getTime())
  }, [walletTransactions, activeFilter])

  // Set loading state based on wallet loading
  useEffect(() => {
    // A silent first sync leaves walletLoading false with the list still empty.
    setIsLoading(walletLoading || (!!awaitingFirstSync && walletTransactions.length === 0))
  }, [walletLoading, awaitingFirstSync, walletTransactions.length])

  // Handle pull-to-refresh
  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true)
    setError(null)
    try {
      // Pull-to-refresh asks the server. refresh() only re-reads this
      // device's stored copy, so it could never show anything new.
      const token = session?.access_token
      if (token) {
        await refreshFromApi(token, { throwOnError: true })
      } else {
        await refresh()
      }
    } catch (e) {
      setError("Couldn't refresh your transactions. Showing what was last loaded. Pull down to try again.")
    } finally {
      setIsRefreshing(false)
    }
  }, [refresh, refreshFromApi, session?.access_token])

  // Group transactions by date for section list rendering
  const groupedTransactions = useMemo(() => {
    const groups: { [key: string]: Transaction[] } = {}

    filteredTransactions.forEach((transaction) => {
      const dateKey = format(transaction.date, "yyyy-MM-dd")
      if (!groups[dateKey]) {
        groups[dateKey] = []
      }
      groups[dateKey].push(transaction)
    })

    // Sort dates in descending order (newest first)
    return Object.entries(groups)
      .sort(([dateA], [dateB]) => new Date(dateB).getTime() - new Date(dateA).getTime())
      .map(([date, txs]) => ({
        date: new Date(date),
        transactions: txs,
      }))
  }, [filteredTransactions])

  // Handle filter change
  const handleFilterChange = (filter: "all" | "deposits" | "withdrawals" | "bounties") => {
    if (filter === activeFilter) return
    setActiveFilter(filter)
  }

  // Get transaction icon based on type
  const getTransactionIcon = (type: Transaction["type"]) => {
    switch (type) {
      case "deposit":
        return <MaterialIcons name="keyboard-arrow-down" size={24} color={theme.text} />
      case "withdrawal":
        return <MaterialIcons name="keyboard-arrow-up" size={24} color={theme.text} />
      case "bounty_posted":
        return <MaterialIcons name="gps-fixed" size={24} color={theme.text} />
      case "bounty_completed":
        return <MaterialIcons name="check-circle" size={20} color={theme.infoText} />
      case "bounty_received":
        return <MaterialIcons name="credit-card" size={20} color={theme.primaryLight} />
      case "escrow":
        return <MaterialIcons name="lock" size={20} color={theme.warningText} />
      case "release":
        return <MaterialIcons name="lock-open" size={20} color={theme.primaryLight} />
      case "refund":
        return <MaterialIcons name="refresh" size={20} color={theme.info} />
    }
  }

  // Get transaction title based on type
  const getTransactionTitle = (transaction: Transaction) => {
    const title = transaction.details.title || DEFAULT_TITLE
    switch (transaction.type) {
      case "deposit":
        return `Deposit via ${transaction.details.method || "Card"}`
      case "withdrawal":
        return `Withdrawal to ${transaction.details.method || "Bank Account"}`
      case "bounty_posted":
        return `Posted Bounty: ${title}`
      case "bounty_completed":
        return `Completed Bounty: ${title}`
      case "bounty_received":
        return `Bounty Earnings: ${title}`
      case "escrow":
        return `Escrow Hold: ${title}`
      case "release":
        return `${getSettlementSummary(transaction).label}: ${title}`
      case "refund":
        return `Refund: ${title}`
    }
  }

  // Render a single transaction item
  const renderTransactionItem = useCallback(({ item: transaction }: { item: Transaction }) => {
    const isPositive = transaction.amount > 0
    const amountColor = isPositive ? theme.success : theme.text
    const settlement = getSettlementSummary(transaction)
    const shouldShowStatus =
      transaction.details.status !== undefined ||
      transaction.details.settlementLabel !== undefined ||
      transaction.details.settlementState !== undefined
    const statusColor =
      settlement.tone === "success"
        ? theme.success
        : settlement.tone === "pending"
          ? theme.warning
          : theme.textSecondary

    return (
      <TouchableOpacity accessibilityRole="button"
        key={transaction.id}
        style={s.transactionCard}
        onPress={() => setSelectedTransaction(transaction)}
        activeOpacity={0.7}
      >
        <View style={s.transactionRow}>
          <View style={s.iconContainer}>
            {getTransactionIcon(transaction.type)}
          </View>

          <View style={s.transactionDetails}>
            <View style={s.transactionHeader}>
              <Text style={s.transactionTitle} numberOfLines={1} ellipsizeMode="tail">
                {getTransactionTitle(transaction)}
              </Text>
              <Text style={[s.transactionAmount, { color: amountColor }]} numberOfLines={1}>
                {isPositive ? "+" : "-"}
                {formatCurrency(Math.abs(transaction.amount))}
              </Text>
            </View>
            <View style={s.transactionMeta}>
              <View style={s.metaRow}>
                <Text style={s.timeText}>{format(transaction.date, "h:mm a")}</Text>
                {shouldShowStatus && (
                  <View style={s.statusRow}>
                    <View style={[s.statusDot, { backgroundColor: statusColor }]} />
                    <Text style={[s.statusText, { color: statusColor }]}>
                      {settlement.label}
                    </Text>
                  </View>
                )}
                {transaction.escrowStatus && (
                  <View style={s.escrowBadge}>
                    <MaterialIcons name="lock" size={10} color="#fff" />
                    <Text style={s.badgeText}>{transaction.escrowStatus.toUpperCase()}</Text>
                  </View>
                )}
                {transaction.disputeStatus === "pending" && (
                  <View style={s.disputeBadge}>
                    <MaterialIcons name="warning" size={10} color="#fff" />
                    <Text style={s.badgeText}>DISPUTE</Text>
                  </View>
                )}
              </View>
            </View>
          </View>
        </View>
      </TouchableOpacity>
    )
  }, [s, theme])

  // Render date header for a group
  const renderDateHeader = useCallback((date: Date) => (
    <View style={s.dateHeader}>
      <Text style={s.dateText}>{format(date, "EEEE, MMMM d, yyyy")}</Text>
    </View>
  ), [s])

  // Flatten grouped transactions for FlatList with section headers
  const flatListData = useMemo(() => {
    const data: Array<{ type: 'header'; date: Date } | { type: 'transaction'; transaction: Transaction }> = []
    groupedTransactions.forEach(group => {
      data.push({ type: 'header', date: group.date })
      group.transactions.forEach(tx => {
        data.push({ type: 'transaction', transaction: tx })
      })
    })
    return data
  }, [groupedTransactions])

  // Render FlatList item
  const renderItem = useCallback(({ item }: { item: typeof flatListData[0] }) => {
    if (item.type === 'header') {
      return renderDateHeader(item.date)
    }
    return renderTransactionItem({ item: item.transaction })
  }, [renderDateHeader, renderTransactionItem])

  // Key extractor for FlatList
  const keyExtractor = useCallback((item: typeof flatListData[0], index: number) => {
    if (item.type === 'header') {
      return `header-${item.date.toISOString()}`
    }
    return item.transaction.id
  }, [])

  return (
    <View className="flex flex-col min-h-screen" style={{ backgroundColor: theme.background }}>
      {/* Header - improved spacing for iPhone */}
      <View className="flex flex-row items-center justify-between p-5 pt-safe">
        <View className="flex flex-row items-center">
          <BrandingLogo size="small" />
        </View>
        <TouchableOpacity
          onPress={onBack}
          style={{
            padding: 10,
            minWidth: 44,
            minHeight: 44,
            justifyContent: 'center',
            alignItems: 'center'
          }}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
      </View>

      {/* Title */}
      <View className="px-5 py-3">
        <Text className="text-2xl font-bold" style={{ color: theme.text }}>Transaction History</Text>
      </View>

      {/* Filters - horizontal scrollable carousel */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 8 }}
        style={{ maxHeight: 70 }}
      >
        <TouchableOpacity accessibilityRole="button"
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderRadius: 20,
            backgroundColor: activeFilter === "all" ? theme.surface : theme.surfaceSecondary,
            minHeight: 44, // iOS touch target
            justifyContent: 'center',
            alignItems: 'center'
          }}
          onPress={() => handleFilterChange("all")}
        >
          <Text style={{
            color: activeFilter === 'all' ? theme.text : theme.textSecondary,
            fontWeight: activeFilter === 'all' ? '600' : '500',
            fontSize: 15
          }}>All Transactions</Text>
        </TouchableOpacity>

        <TouchableOpacity accessibilityRole="button"
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderRadius: 20,
            backgroundColor: activeFilter === "deposits" ? theme.surface : theme.surfaceSecondary,
            minHeight: 44,
            justifyContent: 'center',
            alignItems: 'center',
            marginLeft: 10
          }}
          onPress={() => handleFilterChange("deposits")}
        >
          <Text style={{
            color: activeFilter === 'deposits' ? theme.text : theme.textSecondary,
            fontWeight: activeFilter === 'deposits' ? '600' : '500',
            fontSize: 15
          }}>Deposits</Text>
        </TouchableOpacity>

        <TouchableOpacity accessibilityRole="button"
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderRadius: 20,
            backgroundColor: activeFilter === "withdrawals" ? theme.surface : theme.surfaceSecondary,
            minHeight: 44,
            justifyContent: 'center',
            alignItems: 'center',
            marginLeft: 10
          }}
          onPress={() => handleFilterChange("withdrawals")}
        >
          <Text style={{
            color: activeFilter === 'withdrawals' ? theme.text : theme.textSecondary,
            fontWeight: activeFilter === 'withdrawals' ? '600' : '500',
            fontSize: 15
          }}>Withdrawals</Text>
        </TouchableOpacity>

        <TouchableOpacity accessibilityRole="button"
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderRadius: 20,
            backgroundColor: activeFilter === "bounties" ? theme.surface : theme.surfaceSecondary,
            minHeight: 44,
            justifyContent: 'center',
            alignItems: 'center',
            marginLeft: 10
          }}
          onPress={() => handleFilterChange("bounties")}
        >
          <Text style={{
            color: activeFilter === 'bounties' ? theme.text : theme.textSecondary,
            fontWeight: activeFilter === 'bounties' ? '600' : '500',
            fontSize: 15
          }}>Bounties</Text>
        </TouchableOpacity>
      </ScrollView>

      {/* Error message */}
      {error && (
        <View className="mx-4 mb-4 p-3 rounded-lg" style={{ backgroundColor: theme.errorTint }}>
          <Text style={{ color: theme.errorText, fontSize: 14 }}>{error}</Text>
          <TouchableOpacity accessibilityRole="button" style={{ position: 'absolute', right: 8, top: 8, padding: 8 }} onPress={() => setError(null)}>
            <Text style={{ color: theme.errorText, fontSize: 16 }}>✕</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Stripe-sourced withdrawal history. Rendered above the ledger list
          because for withdrawals Stripe is authoritative — the ledger rows
          below describe our own record of the same events. The section
          self-gates on whether the user has a Connect account, so it stays
          hidden for users who never withdraw and needs no balance-source
          flag; gating it on the flag only hid a real payout record. */}
      <PayoutHistorySection />

      {/* Transaction list - Using FlatList for better scroll performance */}
      <View style={[s.listContainer, { paddingBottom: insets.bottom }]}>
        {isLoading && filteredTransactions.length === 0 ? (
          <View style={s.loadingContainer}>
            <TransactionsListSkeleton count={5} />
          </View>
        ) : walletTransactions.length === 0 && syncFailed ? (
          <EmptyState
            icon="cloud-off"
            tone="info"
            title="We couldn't load your transactions"
            description="Your money is safe. Check your connection and try again."
            actionLabel="Try again"
            onAction={() => void handleRefresh()}
          />
        ) : filteredTransactions.length === 0 ? (
          <EmptyState
            icon="receipt-long"
            title="No transactions found"
            description={
              activeFilter === "all"
                ? "Your transaction history will appear here once you make deposits, withdraw funds, or complete bounties."
                : activeFilter === "deposits"
                ? "No deposits yet. Add funds to your wallet to get started."
                : activeFilter === "withdrawals"
                ? "No withdrawals yet. Your withdrawal history will appear here."
                : "No bounty transactions yet. Complete or post bounties to see them here."
            }
            size="md"
          />
        ) : (
          <FlatList
            data={flatListData}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            contentContainerStyle={s.flatListContent}
            showsVerticalScrollIndicator={true}
            initialNumToRender={15}
            maxToRenderPerBatch={10}
            windowSize={5}
            removeClippedSubviews={true}
            refreshControl={
              <RefreshControl
                refreshing={isRefreshing}
                onRefresh={handleRefresh}
                tintColor={theme.primaryLight}
                colors={['#1FAE49']}
              />
            }
            ListFooterComponent={
              <View style={s.listFooter}>
                <Text style={s.footerText}>
                  {filteredTransactions.length} transaction{filteredTransactions.length !== 1 ? 's' : ''}
                </Text>
              </View>
            }
          />
        )}
      </View>

      {/* Transaction Detail Modal */}
      {selectedTransaction && (
        <TransactionDetailModal transaction={selectedTransaction} onClose={() => setSelectedTransaction(null)} />
      )}
    </View>
  )
}

function makeStyles(t: AppTheme) { return StyleSheet.create({
  listContainer: {
    flex: 1,
    paddingHorizontal: 16,
  },
  loadingContainer: {
    paddingVertical: 24,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
    paddingHorizontal: 20,
  },
  emptyIcon: {
    height: 64,
    width: 64,
    borderRadius: 32,
    backgroundColor: t.surfaceSecondary,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  emptyTitle: {
    color: t.text,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 8,
    textAlign: 'center',
  },
  emptySubtitle: {
    color: t.textSecondary,
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  flatListContent: {
    paddingBottom: 20,
  },
  dateHeader: {
    backgroundColor: t.surfaceSecondary,
    paddingVertical: 8,
  },
  dateText: {
    fontSize: 13,
    fontWeight: '500',
    color: t.textSecondary,
  },
  transactionCard: {
    backgroundColor: t.surface,
    borderRadius: 12,
    padding: 16,
    marginBottom: 10,
    borderWidth: 1,
    ...t.insetBorder, // pressed-in edge: dark top → light bottom
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 2,
  },
  transactionRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconContainer: {
    height: 44,
    width: 44,
    borderRadius: 22,
    backgroundColor: t.surfaceSecondary,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  transactionDetails: {
    flex: 1,
    marginLeft: 14,
    minWidth: 0,
  },
  transactionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  transactionTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: t.text,
    flex: 1,
    marginRight: 10,
  },
  transactionAmount: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.2,
    flexShrink: 0,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  transactionMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  timeText: {
    fontSize: 12,
    color: t.textSecondary,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  escrowBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: withAlpha(t.warning, 0.8),
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
  },
  disputeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: withAlpha(t.error, 0.8),
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
  },
  badgeText: {
    fontSize: 12,
    color: '#ffffff',
    fontWeight: '700',
    marginLeft: 4,
  },
  statusText: {
    fontSize: 12,
    fontWeight: '500',
    textTransform: 'capitalize',
  },
  listFooter: {
    paddingVertical: 16,
    alignItems: 'center',
  },
  footerText: {
    color: t.textSecondary,
    fontSize: 13,
  },
}); }
