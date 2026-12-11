"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { Avatar, AvatarFallback, AvatarImage } from "components/ui/avatar"
import { BrandingLogo } from "components/ui/branding-logo"
import { EmptyState } from "components/ui/empty-state"
import { ConversationsListSkeleton } from "components/ui/skeleton-loaders"
import { useRouter } from "expo-router"
import { cn } from "lib/utils"
import { ROUTES } from "lib/routes"
import React, { useCallback, useMemo, useState } from "react"
import { Alert, FlatList, RefreshControl, Text, TouchableOpacity, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useStatusBarStyle } from "../../../lib/system-bars"
import { Swipeable } from 'react-native-gesture-handler'
import { ConnectionStatus } from '../../../components/connection-status'
import { OfflineStatusBadge } from '../../../components/offline-status-badge'
import { WalletBalanceButton } from '../../../components/ui/wallet-balance-button'
import { useConversations } from "../../../hooks/useConversations"
import { useNormalizedProfile } from '../../../hooks/useNormalizedProfile'
import { useValidUserId } from '../../../hooks/useValidUserId'
import { messageService } from '../../../lib/services/message-service'
import { logClientError as _logClientError } from '../../../lib/services/monitoring'
import { navigationIntent } from '../../../lib/services/navigation-intent'
import { generateInitials } from '../../../lib/services/supabase-messaging'
import type { Conversation } from "../../../lib/types"
import { buildVisibleConversationRows, type ConversationRow } from "../../../lib/utils/conversation-rows"
import { ChatDetailScreen } from "../chat-detail-screen"
import { withReplayMask } from '../../../components/replay-mask';
import { runNavigationPress } from '../../../lib/navigation/navigation-guard';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';

// Helper to format conversation time
function formatConversationTime(updatedAt?: string): string {
  if (!updatedAt) return '';
  
  const date = new Date(updatedAt);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffHrs = Math.floor(diffMs / (1000 * 60 * 60));
  
  if (diffHrs < 1) {
    const diffMins = Math.floor(diffMs / (1000 * 60));
    if (diffMins < 1) return 'Just now';
    return `${diffMins}m ago`;
  }
  if (diffHrs < 24) return `${diffHrs}h ago`;
  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

export function MessengerScreen({
  activeScreen,
  onNavigate,
  onConversationModeChange,
}: {
  activeScreen: string
  onNavigate: (screen: string) => void
  onConversationModeChange?: (inConversation: boolean) => void
}) {
  const { theme } = useAppThemeContext();
  // The green runs to the top and bottom of the display, under the status bar
  // (light icons) and the home indicator.
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const currentUserId = useValidUserId()
  const { conversations, loading, error, markAsRead, deleteConversation, refresh } = useConversations()
  // One row per person (#875), leaving out people with no messages yet; see
  // lib/utils/conversation-rows.ts.
  const conversationRows = useMemo(
    () => buildVisibleConversationRows(conversations, currentUserId),
    [conversations, currentUserId]
  )
  const [activeConversation, setActiveConversation] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true)
    try {
      await refresh()
    } finally {
      setIsRefreshing(false)
    }
  }, [refresh])

  // One conversation opens per tap (lib/navigation/navigation-guard.ts).
  const handleConversationClick = (conversation: ConversationRow) =>
    runNavigationPress(() => void openConversation(conversation))

  const openConversation = async (conversation: ConversationRow) => {
    // A 1:1 row opens the merged thread with that person — the same screen
    // the profile Message button opens — so every route into a direct
    // conversation shows the full history, not just this one bounty's chat.
    const otherUserId = !conversation.isGroup
      ? conversation.participantIds?.find(id => id !== currentUserId)
      : undefined
    if (otherUserId) {
      // Navigate first: the merged thread marks its conversations read itself,
      // and waiting on the network here left a window in which a second tap
      // could still open the chat again.
      void Promise.all(conversation.backingConversationIds.map(id => markConversationReadSafe(id)))
      router.push(ROUTES.MESSAGES.WITH_USER(otherUserId) as any)
      return
    }

    void Promise.all(conversation.backingConversationIds.map(id => markConversationReadSafe(id)))
    setActiveConversation(conversation.id)
    onConversationModeChange?.(true)
  }

  // Utility: determine if id is a UUID (v4-ish) — used to avoid calling Supabase with local ids
  function isUuid(id?: string | null) {
    if (!id) return false
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  }

  // Safely mark conversation as read: if id is a canonical UUID, call hook's markAsRead (Supabase).
  // Otherwise use local messageService.markAsRead to avoid invalid-UUID errors.
  async function markConversationReadSafe(convId: string) {
    try {
      if (isUuid(convId)) {
        await markAsRead(convId)
      } else {
        // local conv id (conv-...), use local message service
        try { await messageService.markAsRead(convId) } catch { /* best-effort */ }
      }
    } catch (e) {
      try { _logClientError('markConversationReadSafe failed', { err: String(e), convId }) } catch {}
    }
  }

  // If another screen set a pending conversation id (e.g. after accept flow), open it
  React.useEffect(() => {
    let mounted = true
    ;(async () => {
      try {
        const pending = await navigationIntent.getAndClearPendingConversationId()
        if (!mounted || !pending) return

        // Quick check in the current conversations list
        const found = conversations.find(c => c.id === pending)
        if (found) {
          setActiveConversation(found.id)
          onConversationModeChange?.(true)
            try { await markConversationReadSafe(found.id) } catch {}
          return
        }

        // Try to fetch the conversation directly from the message store with a few retries.
        // This handles the race where the posting flow created the convo just before navigation.
        let conv = null
        const maxAttempts = 5
        for (let i = 0; i < maxAttempts && mounted; i++) {
          try {
            conv = await messageService.getConversation(pending)
          } catch {
            conv = null
          }
          if (conv) break
          // small backoff
          await new Promise((res) => setTimeout(res, 200))
        }

        if (!mounted) return

        if (conv) {
          // Ensure the hook-backed list is refreshed so the inbox shows the new convo
          try { await refresh() } catch {}
          setActiveConversation(conv.id)
          onConversationModeChange?.(true)
            try { await markConversationReadSafe(conv.id) } catch {}
          return
        }

        // Fallback: refresh the list and try one last time
        try { await refresh() } catch {}
        const after = conversations.find(c => c.id === pending) || (await messageService.getConversation(pending))
        if (after) {
          setActiveConversation(after.id)
          onConversationModeChange?.(true)
         try { await markConversationReadSafe(after.id) } catch {}
        }
      } catch (e) {
        console.error('Messenger: failed to open pending conversation', e)
        try { _logClientError('Messenger failed to open pending conversation', { error: String(e) }) } catch {}
      }
    })()
    return () => { mounted = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleBackToInbox = useCallback(() => {
    setActiveConversation(null)
    onConversationModeChange?.(false)
    refresh() // Refresh conversation list when returning
  }, [onConversationModeChange, refresh])

  const handleDeleteConversation = useCallback((conversation: ConversationRow) => {
    Alert.alert(
      'Delete Conversation',
      `Are you sure you want to delete your conversation with ${conversation.name}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              for (const id of conversation.backingConversationIds) {
                await deleteConversation(id)
              }
            } catch {
              Alert.alert("Couldn't delete conversation", "Please try again.")
            }
          },
        },
      ]
    )
  }, [deleteConversation])

  // Optimized keyExtractor for FlatList
  const keyExtractor = useCallback((item: ConversationRow) => item.id, []);

  // Optimized render function for FlatList
  const renderConversationItem = useCallback(({ item }: { item: ConversationRow }) => (
    <ConversationItem 
      conversation={item} 
      onPress={() => handleConversationClick(item)}
      onDelete={() => handleDeleteConversation(item)}
    />
  ), [handleConversationClick, handleDeleteConversation]);

  // getItemLayout for better scroll performance
  const getItemLayout = useCallback((_: any, index: number) => ({
    length: 76, // Approximate height: 12px (padding-top) + 48px (content) + 12px (padding-bottom) + 4px (margin)
    offset: 76 * index,
    index,
  }), []);

  // Empty list component
  const ListEmptyComponent = useCallback(() => {
    if (loading) {
      return (
        <View className="px-4 py-6">
          <ConversationsListSkeleton count={5} />
        </View>
      );
    }
    
    if (error) {
      return (
        <EmptyState
          icon="cloud-off"
          title="Unable to Load Messages"
          description="Check your internet connection and try again"
          actionLabel="Try Again"
          onAction={handleRefresh}
        />
      );
    }
    
    return (
      <EmptyState
        icon="chat-bubble-outline"
        title="No Messages Yet"
        description="Start chatting by accepting a bounty or posting one. All your conversations will appear here."
        actionLabel="Browse Bounties"
        onAction={() => onNavigate?.('bounty')}
      />
    );
  }, [loading, error, onNavigate, handleRefresh]);

  if (activeConversation) {
    const conversation = conversations.find((c) => c.id === activeConversation)
    if (conversation) {
      return <ChatDetailScreen conversation={conversation} onBack={handleBackToInbox} />
    }
  }

  return (
    <View className="flex flex-col min-h-screen bg-[#008E2A]" style={{ paddingTop: insets.top }}>
      <InboxStatusBar />
      {/* Connection Status Banner - appears at top when offline */}
      <ConnectionStatus showQueueCount={true} />
      <View className="p-4 pt-3 pb-2">
        <View className="flex-row justify-between items-center mb-2">
          <View className="flex-row items-center">
            <BrandingLogo size="medium" />
          </View>
          <View style={{ transform: [{ translateX: -2 }, { translateY: 1 }] }}>
            <WalletBalanceButton onPress={() => onNavigate?.('wallet')} />
          </View>
        </View>
      </View>

      <View className="px-4 py-2 flex-row justify-between items-center">
        <Text className="text-xl font-bold" style={{ color: theme.onPrimary }}>INBOX</Text>

        {/* Right-side actions: refresh, create new group (icon), and offline badge */}
        <View className="flex-row items-center gap-4">
          <TouchableOpacity accessibilityLabel="Refresh" accessibilityRole="button" onPress={refresh} className="p-2 rounded">
            <MaterialIcons name="refresh" size={20} color="white" />
          </TouchableOpacity>

          {/* New group creation not implemented; icon removed */}

          <OfflineStatusBadge />
        </View>
      </View>

      {error && (
        <View className="mx-4 mb-2 p-3 bg-red-500/20 border border-red-500 rounded">
          <Text className="text-sm text-red-100">{error}</Text>
        </View>
      )}
    
      <FlatList
        data={conversationRows}
        keyExtractor={keyExtractor}
        renderItem={renderConversationItem}
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 96 }}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={ListEmptyComponent}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefresh}
            tintColor={theme.text}
            colors={['#008E2A']}
          />
        }
        // Performance optimizations
        getItemLayout={getItemLayout}
        removeClippedSubviews={true}
        maxToRenderPerBatch={10}
        windowSize={5}
        initialNumToRender={10}
      />

      {/* Bottom navigation is provided by the app container (BountyApp) */}
    </View>
  )
}


interface ConversationItemProps {
  conversation: Conversation
  onPress: () => void
  onDelete: () => void
}

const ConversationItem = React.memo<ConversationItemProps>(function ConversationItem({ 
  conversation, 
  onPress, 
  onDelete 
}) {
  const { theme } = useAppThemeContext();
  const router = useRouter()
  const currentUserId = useValidUserId()
  
  // Memoize time formatting
  const time = useMemo(
    () => formatConversationTime(conversation.updatedAt),
    [conversation.updatedAt]
  );
  
  // Memoize other participant ID lookup
  const otherUserId = useMemo(
    () => conversation.participantIds?.find(id => id !== currentUserId),
    [conversation.participantIds, currentUserId]
  );
  
  // Fetch the other user's profile for 1:1 chats
  const { profile: otherUserProfile } = useNormalizedProfile(otherUserId)
  
  // Memoize display values
  const displayName = useMemo(
    () => !conversation.isGroup && otherUserProfile?.username 
      ? otherUserProfile.username 
      : conversation.name,
    [conversation.isGroup, conversation.name, otherUserProfile?.username]
  );
  
  const avatarUrl = useMemo(
    () => !conversation.isGroup && otherUserProfile?.avatar 
      ? otherUserProfile.avatar 
      : conversation.avatar,
    [conversation.isGroup, conversation.avatar, otherUserProfile?.avatar]
  );
  
  // Memoize initials generation
  const initials = useMemo(
    () => generateInitials(otherUserProfile?.username, otherUserProfile?.name),
    [otherUserProfile?.username, otherUserProfile?.name]
  );
  
  const handleAvatarPress = useCallback((e: any) => {
    e.stopPropagation()
    if (otherUserId && !conversation.isGroup) {
      router.push(`/profile/${otherUserId}`)
    }
  }, [otherUserId, conversation.isGroup, router]);
  
  // Memoize swipe action render
  const renderRightActions = useCallback(() => (
    <TouchableOpacity accessibilityRole="button"
      className="bg-red-500 justify-center items-center px-6 rounded-lg my-1 mr-2"
      onPress={onDelete}
    >
      <MaterialIcons name="delete" size={24} color="white" />
      <Text className="text-white text-xs mt-1">Delete</Text>
    </TouchableOpacity>
  ), [onDelete]);
  
  return (
    <Swipeable
      renderRightActions={renderRightActions}
      overshootRight={false}
      friction={2}
    >
      <TouchableOpacity accessibilityRole="button" className="flex-row items-center p-3 rounded-lg bg-[#008E2A]" onPress={onPress}>
        <TouchableOpacity accessibilityRole="button" onPress={handleAvatarPress} disabled={!otherUserId || conversation.isGroup}>
          <View className="relative">
            {conversation.isGroup ? (
              <GroupAvatar />
            ) : (
              <Avatar className="h-12 w-12">
                <AvatarImage src={avatarUrl || "/placeholder.svg?height=48&width=48"} alt={displayName} />
                <AvatarFallback className="bg-[#22262C] text-[#929497]">
                  {initials}
                </AvatarFallback>
              </Avatar>
            )}
          </View>
        </TouchableOpacity>

        <View className="ml-3 flex-1 min-w-0">
          <View className="flex-row justify-between items-center">
            <Text className="font-medium" style={{ color: theme.onPrimary }}>{displayName}</Text>
            <Text className="text-xs text-[#1FAE49]">{time}</Text>
          </View>
          <View className="flex-row justify-between items-center mt-1">
            <Text className={cn("text-sm truncate max-w-[200px]", "text-[#929497]")}>
              {conversation.lastMessage ?? 'No messages yet'}
            </Text>
            {(conversation.unread ?? 0) > 0 && (
              <View className="bg-blue-500 rounded-full h-5 w-5 flex items-center justify-center">
                <Text className="text-xs" style={{ color: theme.onPrimary }}>{conversation.unread}</Text>
              </View>
            )}
          </View>
        </View>
      </TouchableOpacity>
    </Swipeable>
  )
});

function GroupAvatar() {
  return (
    <View className="relative h-12 w-12">
      <View className="absolute top-0 left-0 h-8 w-8 rounded-full bg-[#22262C] border-2 border-[#008E2A] flex items-center justify-center overflow-hidden">
        <Avatar className="h-full w-full">
          <AvatarImage src="/placeholder.svg?height=32&width=32" alt="Member 1" />
          <AvatarFallback className="bg-[#22262C] text-[#929497] text-xs">M1</AvatarFallback>
        </Avatar>
      </View>
      <View className="absolute top-1 right-0 h-8 w-8 rounded-full bg-[#22262C] border-2 border-[#008E2A] flex items-center justify-center overflow-hidden">
        <Avatar className="h-full w-full">
          <AvatarImage src="/placeholder.svg?height=32&width=32" alt="Member 2" />
          <AvatarFallback className="bg-[#22262C] text-[#929497] text-xs">M2</AvatarFallback>
        </Avatar>
      </View>
      <View className="absolute bottom-0 left-1 h-8 w-8 rounded-full bg-[#22262C] border-2 border-[#008E2A] flex items-center justify-center overflow-hidden">
        <Avatar className="h-full w-full">
          <AvatarImage src="/placeholder.svg?height=32&width=32" alt="Member 3" />
          <AvatarFallback className="bg-[#22262C] text-[#929497] text-xs">M3</AvatarFallback>
        </Avatar>
      </View>
    </View>
  )
}

export default withReplayMask(MessengerScreen);

/** Light icons on the inbox's green; only while the inbox list is showing. */
function InboxStatusBar() {
  useStatusBarStyle('light')
  return null
}
