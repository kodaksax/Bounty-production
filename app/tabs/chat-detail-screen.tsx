"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { Avatar, AvatarFallback, AvatarImage } from "components/ui/avatar"
import { useRouter } from "expo-router"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { BlurView } from "expo-blur"
import { Image } from "expo-image"
import { ActivityIndicator, Alert, FlatList, Keyboard, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native"
import { useAppThemeContext } from '../../lib/themes/AppThemeContext'
import type { AppTheme } from '../../lib/themes/types'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AttachmentViewerModal } from "../../components/attachment-viewer-modal"
import { EmojiPicker } from "../../components/EmojiPicker"
import { MessageActions } from "../../components/MessageActions"
import { MessageBubble, type QuotedMessage } from "../../components/MessageBubble"
import { PinnedMessageHeader } from "../../components/PinnedMessageHeader"
import { ReportModal } from "../../components/ReportModal"
import { TypingIndicator } from "../../components/TypingIndicator"
import { ErrorState } from '../../components/ui/error-state'
import { KeyboardAvoidingScreen } from '../../components/ui/keyboard-avoiding'
import { useAttachmentUpload } from '../../hooks/use-attachment-upload'
import { useMarkChatRead } from "../../hooks/useMarkChatRead"
import { useMessages } from "../../hooks/useMessages"
import { useNormalizedProfile } from "../../hooks/useNormalizedProfile"
import { isServerMessage } from "../../lib/utils/hired-phase"
import { useTypingIndicator } from "../../hooks/useSocketStub"
import { useValidUserId } from '../../hooks/useValidUserId'
import { useMessageDraft } from '../../hooks/useMessageDraft'
import { blockingService } from "../../lib/services/blocking-service"
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from "../../lib/services/private-media"
import { generateInitials } from "../../lib/services/supabase-messaging"
import type { Attachment, Conversation, Message } from "../../lib/types"
import { getValidAvatarUrl } from "../../lib/utils/avatar-utils"
import { getMediaKind, getMediaMimeType, mediaFileName, mediaPreviewLabel } from "../../lib/utils/message-media"
import { chatContactAllowed } from "../../lib/services/chat-contact-service"
import { messagingStrings } from "../../lib/strings/messaging"
import { describeChatContactBlock } from "../../lib/utils/chat-contact-rules"
import { ChatSafetyWarning } from "../../components/chat-safety-warning"
import { useChatSendProtection, useChatSendScope } from "../../hooks/use-chat-send-protection"
import { detectOffPlatformRisk, latestIncomingRisk } from "../../lib/utils/off-platform-risk"
import { COMPOSER_WEB_ROWS } from "../../lib/web/composer-input"
import { withAlpha } from '../../lib/utils';
import { showToast } from '../../lib/toast';
import { ChatMessagesListSkeleton } from '../../components/ui/skeleton-loaders';
 
/**
 * A non-message row interleaved into the thread by time — the bounty inbox
 * uses these for its interactive action cards. Ids must not collide with
 * message ids (prefix them).
 */
export interface ChatTimelineItem {
  id: string
  createdAt: string
  render: () => ReactNode
}

type ThreadRow =
  | { kind: 'message'; id: string; message: Message }
  | { kind: 'timeline'; id: string; item: ChatTimelineItem }

interface ChatDetailScreenProps {
  conversation: Conversation
  onBack?: () => void
  onNavigate?: (screen?: string) => void
  /** Extra rows merged into the thread in time order. */
  timelineItems?: ChatTimelineItem[]
  /**
   * The header name, when the screen around this one already knows it (the
   * job thread resolves the other person itself). `null` means it is still
   * being looked up: the header shows a loading bar, never a guess.
   * Omitted: the name comes from the other participant's profile.
   */
  headerTitle?: string | null
  /** Second header line (e.g. the job's title). */
  headerSubtitle?: string
  /** Rendered at the right edge of the header. */
  headerRight?: ReactNode
  /** Rendered between the header and the thread. */
  topBanner?: ReactNode
  /** Replaces the composer, e.g. while no conversation exists yet. */
  composerOverride?: ReactNode
  /** Pinned directly above the message box, e.g. a job thread's next-step card. */
  aboveComposer?: ReactNode
  /** Called after a message from the composer is accepted by sendMessage. */
  onMessageSent?: () => void
  /**
   * Don't draw the server's own messages (message_type 'system': "Applied to
   * this bounty." and the like) as a person's bubble. The job thread sets it:
   * each of those moments already has its own timeline card. Decided by
   * type only (isServerMessage), never by matching text.
   */
  hideServerMessages?: boolean
}

export function ChatDetailScreen({
  conversation,
  onBack,
  onNavigate,
  timelineItems,
  headerTitle,
  headerSubtitle,
  headerRight,
  topBanner,
  composerOverride,
  aboveComposer,
  onMessageSent,
  hideServerMessages = false,
}: ChatDetailScreenProps) {
  const router = useRouter()
  const { theme } = useAppThemeContext()
  const s = useMemo(() => makeStyles(theme), [theme])
  const currentUserId = useValidUserId()
  const { 
    messages, 
    loading, 
    error, 
    loadError,
    dismissError,
    refresh: refreshMessages,
    pinnedMessage,
    sendMessage, 
    retryMessage,
    pinMessage,
    unpinMessage,
    copyMessage,
  } = useMessages(conversation.id)
  useMarkChatRead({ conversationId: conversation.id, messages, userId: currentUserId })
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null)
  const [showActions, setShowActions] = useState(false)
  const [showReportModal, setShowReportModal] = useState(false)
  const [inputText, setInputText] = useMessageDraft(currentUserId, conversation.id)
  // Attachment staged in the composer: already uploaded, not yet sent, so the
  // user can add a caption (or back out) before it goes to the thread.
  const [pendingAttachment, setPendingAttachment] = useState<Attachment | null>(null)
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const [viewerAttachment, setViewerAttachment] = useState<Attachment | null>(null)
  // Message quoted by the reply being composed, shown above the input.
  const [replyingTo, setReplyingTo] = useState<Message | null>(null)
  // Briefly emphasised after jumping to it from a reply's quote.
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputRef = useRef<TextInput>(null)
  const sendInFlight = useRef(false)
  const listRef = useRef<FlatList<ThreadRow>>(null)
  // The list is `inverted`, so it opens on the newest message with no scroll
  // choreography: index 0 is the bottom of the screen. Data is therefore
  // newest-first; `messages` stays oldest-first for everything else.
  const listData = useMemo<ThreadRow[]>(() => {
    const shown = hideServerMessages ? messages.filter(m => !isServerMessage(m)) : messages
    const rows: ThreadRow[] = shown.map(m => ({ kind: 'message', id: m.id, message: m }))
    if (timelineItems && timelineItems.length > 0) {
      const timeOf = (r: ThreadRow) => {
        const t = new Date(r.kind === 'message' ? r.message.createdAt : r.item.createdAt).getTime()
        return Number.isFinite(t) ? t : 0
      }
      for (const item of timelineItems) rows.push({ kind: 'timeline', id: item.id, item })
      // Stable sort keeps same-timestamp messages in their original order.
      rows.sort((a, b) => timeOf(a) - timeOf(b))
    }
    return rows.reverse()
  }, [messages, timelineItems, hideServerMessages])
  const typingUsersRef = useTypingIndicator(conversation.id)
  const insets = useSafeAreaInsets()
  const confirmSend = useChatSendProtection(conversation.id)
  const captureSendScope = useChatSendScope(conversation.id)
  const composerRisk = useMemo(() => detectOffPlatformRisk(inputText), [inputText])
  // A boolean, so the list footer below changes only when the warning appears or goes.
  const composerWarns = !!composerRisk
  const incomingRisk = useMemo(() => latestIncomingRisk(messages,
    message => currentUserId !== null && message.senderId !== currentUserId &&
      (!message.conversationId || message.conversationId === conversation.id)
  ), [messages, currentUserId, conversation.id])

  // Get the other participant's ID (not the current user) for 1:1 chats.
  // Wait for currentUserId to resolve before picking a participant — while
  // auth is still loading, currentUserId is null and `!== null` matches every
  // id, which could resolve to the current user's own id and briefly show
  // their profile instead of the recipient's.
  const otherUserId = !conversation.isGroup && conversation.participantIds && currentUserId
    ? conversation.participantIds.find(id => id !== currentUserId)
    : null

  // Fetch the other user's profile for 1:1 chats.
  // useNormalizedProfile treats a missing id as "the signed-in user" and
  // returns their OWN profile, so it is only asked when there is another
  // person, and its answer is only used when it is that person's profile.
  // Before this, a thread whose other participant wasn't known yet (auth
  // still loading, or a job thread before its counterpart loaded) showed the
  // viewer's own name as the chat title (Whole-Job Test E2E-13).
  const { profile: otherUserProfile, loading: otherProfileLoading } = useNormalizedProfile(
    otherUserId || undefined,
    { enabled: !!otherUserId }
  )
  const otherProfile =
    otherUserId && otherUserProfile && String(otherUserProfile.id) === String(otherUserId) ? otherUserProfile : null

  // null while the name is still being looked up: the header shows a loading
  // bar rather than a placeholder or someone else's name.
  const displayName: string | null = resolveChatHeaderName({
    headerTitle,
    isGroup: !!conversation.isGroup,
    conversationName: conversation.name,
    otherUserId: otherUserId ?? null,
    profileUsername: otherProfile?.username ?? null,
    profileLoading: otherProfileLoading,
    viewerKnown: !!currentUserId,
  })
  const nameForText = displayName ?? 'them'
  const avatarUrl = !conversation.isGroup && otherProfile?.avatar
    ? otherProfile.avatar
    : conversation.avatar
  const validAvatarUrl = getValidAvatarUrl(avatarUrl)

  // Generate initials for fallback
  const initials = generateInitials(
    otherProfile?.username ?? displayName ?? undefined,
    otherProfile?.name
  )

  const handleSendMessage = async (
    text: string,
    mediaUrl?: string | null,
    replyTo?: string | null
  ) => {
    if (!await sendMessage(text, mediaUrl, replyTo)) {
      throw new Error('Failed to send message')
    }
    onMessageSent?.()
    // Offset 0 is the newest message in an inverted list.
    setTimeout(() => listRef.current?.scrollToOffset({ offset: 0, animated: true }), 100)
  }

  const { pickAttachment, isPicking, isUploading } = useAttachmentUpload({
    bucket: PRIVATE_MEDIA_BUCKET,
    folder: privateMediaFolder('messages', conversation.id, currentUserId),
    allowsMultiple: false,
    // A device-local cache key can't be opened by the recipient, so never send
    // one as an attachment.
    requireRemote: true,
  })

  const handlePickAttachment = async () => {
    setShowEmojiPicker(false)
    // Photos and files wait until a hired job's money is held (20261219120000).
    // Say so before picking, so nothing is uploaded that can't be sent.
    if (conversation.id && (await chatContactAllowed(conversation.id)) === false) {
      Alert.alert(messagingStrings.attachmentsLockedTitle, describeChatContactBlock(['attachment']))
      return
    }
    const uploaded = await pickAttachment()
    if (!uploaded || uploaded.length === 0) return
    // Stage it in the composer rather than firing it off immediately, so a
    // caption can be attached and the wrong photo can be removed.
    setPendingAttachment(uploaded[0])
  }

  const handleSend = async () => {
    if (sendInFlight.current) return
    const textToSend = inputText.trim()
    const attachment = pendingAttachment
    // Only ever send the remote URL — `requireRemote` guarantees one exists on
    // a staged attachment, and a local file:// path would be a dead link for
    // the recipient.
    const mediaUrl = attachment?.remoteUri ?? null
    const quoted = replyingTo
    if (!textToSend && !mediaUrl) return
    sendInFlight.current = true
    const isCurrentSend = captureSendScope()
    try {
      if (!await confirmSend(textToSend, { hasAttachment: !!mediaUrl }) || !isCurrentSend()) return
      setInputText('')
      setPendingAttachment(null)
      setReplyingTo(null)
      setShowEmojiPicker(false)
      await handleSendMessage(textToSend, mediaUrl, quoted?.id ?? null)
    } catch {
      // Restore the composer so nothing the user typed or picked is lost.
      if (isCurrentSend()) {
        setInputText(inputText)
        setPendingAttachment(attachment)
        setReplyingTo(quoted)
      }
    } finally {
      sendInFlight.current = false
    }
  }

  const handleInsertEmoji = useCallback((emoji: string) => {
    setInputText(prev => prev + emoji)
  }, [setInputText])

  // Focusing the composer means "I want to write" -- bring the thread back to
  // the newest message (offset 0 in the inverted list) if the viewer had
  // scrolled up through history.
  const handleInputFocus = useCallback(() => {
    setShowEmojiPicker(false)
    listRef.current?.scrollToOffset({ offset: 0, animated: true })
  }, [])

  const handleToggleEmojiPicker = useCallback(() => {
    setShowEmojiPicker(prev => {
      // Close the system keyboard first; otherwise it and the picker stack and
      // push the composer off-screen.
      if (!prev) Keyboard.dismiss()
      return !prev
    })
  }, [])

  const handleMediaPress = useCallback((mediaUrl: string) => {
    setViewerAttachment({
      id: mediaUrl,
      name: mediaFileName(mediaUrl),
      uri: mediaUrl,
      remoteUri: mediaUrl,
      mimeType: getMediaMimeType(mediaUrl),
    })
  }, [])

  // Stable identity: this is a dependency of the memoized `renderMessage`
  // below, which in turn is passed as `onRetry` to every memoized
  // MessageBubble row. An unstable handleRetry busts that memo on every
  // render (e.g. every keystroke while composing), forcing every visible
  // message bubble to re-render.
  const handleRetry = useCallback(async (messageId: string) => {
    const refused = await retryMessage(messageId)
    // Refused for contact details: back in the composer to edit.
    if (refused) setInputText(prev => (prev.trim() ? `${prev}\n${refused}` : refused))
  }, [retryMessage, setInputText])

  const handleLongPress = useCallback((messageId: string) => {
    setSelectedMessageId(messageId)
    setShowActions(true)
  }, [])

  const handleReply = () => {
    if (!selectedMessageId) return
    const message = messages.find(m => m.id === selectedMessageId)
    if (!message) return
    setReplyingTo(message)
    setShowEmojiPicker(false)
    // Bring the keyboard up so the reply can be typed straight away.
    setTimeout(() => inputRef.current?.focus(), 50)
  }

  const senderLabelFor = useCallback(
    (senderId: string) => {
      if (currentUserId !== null && senderId === currentUserId) return 'You'
      return conversation.isGroup ? 'Group member' : nameForText
    },
    [currentUserId, conversation.isGroup, nameForText]
  )

  // Resolve each reply's quoted message from the thread. If the original is no
  // longer available, skip rendering the quote until reply metadata exists.
  const quotesById = useMemo(() => {
    const byId = new Map(messages.map(m => [m.id, m] as const))
    const quotes = new Map<string, QuotedMessage>()
    for (const m of messages) {
      if (!m.replyTo) continue
      const original = byId.get(m.replyTo)
      if (!original) continue
      quotes.set(m.id, {
        id: original.id,
        senderLabel: senderLabelFor(original.senderId),
        text: original.text,
        mediaUrl: original.mediaUrl,
      })
    }
    return quotes
  }, [messages, senderLabelFor])

  const handleQuotePress = useCallback(
    (messageId: string) => {
      const index = listData.findIndex(m => m.id === messageId)
      if (index === -1) return
      listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 })
      setHighlightedMessageId(messageId)
      if (highlightTimer.current) clearTimeout(highlightTimer.current)
      highlightTimer.current = setTimeout(() => setHighlightedMessageId(null), 1600)
    },
    [listData]
  )

  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current)
    },
    []
  )

  const handlePin = async () => {
    if (!selectedMessageId) return
    const message = messages.find(m => m.id === selectedMessageId)
    if (message?.isPinned) {
      await unpinMessage(selectedMessageId)
    } else {
      await pinMessage(selectedMessageId)
    }
  }

  const handleCopy = async () => {
    if (!selectedMessageId) return
    if (await copyMessage(selectedMessageId)) showToast({ message: 'Message copied to clipboard' })
  }

  const handleReport = async () => {
    if (!selectedMessageId) return
    setShowActions(false)
    setShowReportModal(true)
  }

  const handleBlockUser = () => {
    setShowActions(false)
    if (!otherUserId || conversation.isGroup) return
    Alert.alert(
      'Block User',
      `Block ${nameForText}? They won't be able to message you again.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Block',
          style: 'destructive',
          onPress: async () => {
            const result = await blockingService.blockUser(otherUserId)
            if (result.success) {
              showToast({ message: `${nameForText} has been blocked.` })
              onBack?.()
            } else {
              Alert.alert("Something went wrong", result.error || 'Failed to block user')
            }
          },
        },
      ]
    )
  }

  const handlePinnedMessagePress = () => {
    if (!pinnedMessage) return
    const index = listData.findIndex(m => m.id === pinnedMessage.id)
    if (index !== -1) {
      listRef.current?.scrollToIndex({ index, animated: true })
    }
  }

  const renderMessage = useCallback(({ item: row }: { item: ThreadRow }) => {
    if (row.kind === 'timeline') return <>{row.item.render()}</>
    const message = row.message
    return (
      <MessageBubble
        id={message.id}
        text={message.text}
        mediaUrl={message.mediaUrl}
        isUser={currentUserId !== null && message.senderId === currentUserId}
        status={message.status}
        isPinned={message.isPinned}
        replyTo={message.replyTo ? quotesById.get(message.id) : undefined}
        isHighlighted={message.id === highlightedMessageId}
        onLongPress={handleLongPress}
        onRetry={handleRetry}
        onMediaPress={handleMediaPress}
        onReplyPress={handleQuotePress}
      />
    )
  }, [
    handleLongPress,
    handleRetry,
    handleMediaPress,
    handleQuotePress,
    currentUserId,
    quotesById,
    highlightedMessageId,
  ])

  // Rendered as ListHeaderComponent: in an inverted list the header sits at
  // the bottom, under the newest message. Stable identity so FlatList doesn't
  // remount it on every render (e.g. every keystroke in the composer).
  const renderFooter = useCallback(() => {
    const isTyping = typingUsersRef.current && typingUsersRef.current.size > 0
    return (
      <View>
        {isTyping && <TypingIndicator userName={nameForText} />}
        {incomingRisk ? (
          // While the composer shows its own warning, only the Report link
          // stays here: the same notice twice crowded out the messages (#1111).
          <ChatSafetyWarning risk={incomingRisk.risk} reportOnly={composerWarns} onReport={() => {
            setSelectedMessageId(incomingRisk.message.id)
            setShowReportModal(true)
          }} />
        ) : (
          <Text style={s.disclaimer} accessibilityRole="text">
            {messagingStrings.offPlatformDisclaimer}
          </Text>
        )}
      </View>
    )
  }, [typingUsersRef, nameForText, s.disclaimer, incomingRisk, composerWarns])

  const selectedMessage = messages.find(m => m.id === selectedMessageId)
  const canReplyToSelectedMessage =
    !!selectedMessage && selectedMessage.status !== 'sending' && selectedMessage.status !== 'failed'
  // A staged attachment is enough on its own — an image with no caption is a
  // perfectly valid message.
  const canSend = inputText.trim().length > 0 || !!pendingAttachment?.remoteUri

  return (
    <View style={s.container}>
      {/* Header */}
      {/* Meets the top of the display: its colour runs under the status bar. */}
      <View style={[s.header, { paddingTop: insets.top + 12 }]}>
        <View style={s.headerInner}>
          <TouchableOpacity
            onPress={onBack}
            style={s.backButton}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Back to conversations"
          >
            <MaterialIcons name="arrow-back" size={24} color={theme.text} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              if (otherUserId && !conversation.isGroup) {
                router.push(`/profile/${otherUserId}`)
              }
            }}
            disabled={!otherUserId || conversation.isGroup}
            style={s.headerProfile}
            accessibilityRole={!otherUserId || conversation.isGroup ? undefined : "button"}
            accessibilityLabel={!otherUserId || conversation.isGroup ? undefined : `View ${nameForText}'s profile`}
          >
            <Avatar style={s.headerAvatar}>
              <AvatarImage src={validAvatarUrl} alt={displayName ?? ''} />
              <AvatarFallback style={s.avatarFallback}>
                <Text style={s.avatarFallbackText}>{initials}</Text>
              </AvatarFallback>
            </Avatar>
            <View style={{ flex: 1 }}>
              {displayName === null ? (
                <View
                  style={s.headerNameLoading}
                  accessible
                  accessibilityRole="progressbar"
                  accessibilityLabel="Loading name"
                  testID="chat-header-name-loading"
                />
              ) : (
                // Two lines, so a long name stays readable at large text sizes.
                <Text style={s.headerName} numberOfLines={2}>{displayName}</Text>
              )}
              {!!headerSubtitle && (
                <Text style={s.headerSubtext} numberOfLines={1}>{headerSubtitle}</Text>
              )}
              {conversation.isGroup && (
                <Text style={s.headerSubtext}>
                  {conversation.participantIds?.length || 0} members
                </Text>
              )}
            </View>
          </TouchableOpacity>
          {headerRight}
        </View>
      </View>

      {topBanner}

      {/* Pinned Message Header */}
      {pinnedMessage && (
        <PinnedMessageHeader
          text={pinnedMessage.text}
          onPress={handlePinnedMessagePress}
          onDismiss={() => unpinMessage(pinnedMessage.id)}
        />
      )}

      {/* Error banner */}
      {error && (
        <View style={s.errorBanner} accessibilityRole="alert">
          <Text style={[s.errorText, { flex: 1 }]}>{error}</Text>
          <TouchableOpacity
            onPress={dismissError}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
          >
            <MaterialIcons name="close" size={18} color={theme.errorText} />
          </TouchableOpacity>
        </View>
      )}

      {/* Messages and Input */}
      {/* Full-bleed Stack route with no bottom nav under it, so the composer
          docks to the very bottom edge: `offset={insets.bottom}` pads exactly
          the home-indicator area while the keyboard is closed and exactly the
          keyboard's overlap while it is open -- never both. */}
      <KeyboardAvoidingScreen style={s.keyboardAvoidingContainer} offset={insets.bottom}>
        {loading ? (
          <ChatMessagesListSkeleton />
        ) : (
          <View style={{ flex: 1 }}>
            {loadError && listData.length === 0 ? (
              // The thread didn't load and nothing is saved: say so, rather
              // than show an empty conversation.
              <View style={{ flex: 1, justifyContent: 'center' }}>
                <ErrorState
                  error={loadError}
                  title="Unable to load messages"
                  onRetry={() => void refreshMessages()}
                  variant="compact"
                />
              </View>
            ) : (
              <FlatList
                ref={listRef}
                data={listData}
                inverted
                renderItem={renderMessage}
                keyExtractor={(item) => item.id}
                contentContainerStyle={s.messageList}
                ListHeaderComponent={renderFooter}
                maxToRenderPerBatch={20}
                initialNumToRender={15}
                windowSize={10}
                /* No getItemLayout: rows are variable height (multi-line text and
                   image attachments), so a fixed estimate mis-positions
                   scrollToIndex. onScrollToIndexFailed handles the retry. */
                // Follow new messages while the viewer is at (or within 80px of)
                // the bottom; hold their place if they have scrolled up to read.
                maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 80 }}
                onScrollToIndexFailed={(info) => {
                  const wait = new Promise(resolve => setTimeout(resolve, 500))
                  wait.then(() => {
                    listRef.current?.scrollToIndex({ index: info.index, animated: true })
                  })
                }}
              />
            )}
            {aboveComposer}
            {/* Message Input */}
            {composerOverride ? (
              <View style={s.inputContainer}>{composerOverride}</View>
            ) : (
            <View style={s.inputContainer}>
              <ChatSafetyWarning risk={composerRisk} />
              {/* Message being replied to */}
              {replyingTo && (
                <View style={s.replyRow} accessibilityLabel={`Replying to ${senderLabelFor(replyingTo.senderId)}`}>
                  <View style={s.replyBar} />
                  <View style={s.replyBody}>
                    <Text style={s.replyLabel} numberOfLines={1}>
                      Replying to {senderLabelFor(replyingTo.senderId)}
                    </Text>
                    <Text style={s.replyPreview} numberOfLines={1}>
                      {replyingTo.text.trim() || mediaPreviewLabel(replyingTo.mediaUrl)}
                    </Text>
                  </View>
                  <TouchableOpacity
                    onPress={() => setReplyingTo(null)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel="Cancel reply"
                  >
                    <MaterialIcons name="close" size={20} color={theme.textSecondary} />
                  </TouchableOpacity>
                </View>
              )}
              {/* Staged attachment preview */}
              {pendingAttachment && (
                <View style={s.pendingRow}>
                  <View style={s.pendingPreview}>
                    {isPreviewableImage(pendingAttachment) ? (
                      <Image
                        source={{ uri: pendingAttachment.uri || pendingAttachment.remoteUri }}
                        style={s.pendingImage}
                        contentFit="cover"
                        accessibilityIgnoresInvertColors
                      />
                    ) : (
                      <View style={s.pendingFileIcon}>
                        <MaterialIcons name="insert-drive-file" size={22} color={theme.textSecondary} />
                      </View>
                    )}
                  </View>
                  <Text style={s.pendingName} numberOfLines={1}>
                    {pendingAttachment.name}
                  </Text>
                  <TouchableOpacity
                    onPress={() => setPendingAttachment(null)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel="Remove attachment"
                  >
                    <MaterialIcons name="close" size={20} color={theme.textSecondary} />
                  </TouchableOpacity>
                </View>
              )}
              {/* Glass composer (iOS-style): a round "+" button beside a pill
                  input. Frosted with expo-blur (already in the native build);
                  a hairline light rim and soft shadow give the glass edge.
                  On web each BlurView is an absolutely positioned div with
                  backdrop-filter, so it ignores taps (pointerEvents="none")
                  and the TextInput is positioned with a zIndex
                  (s.inlineTextInput) to paint above it. Without both, the
                  blur covered the text box: it blurred the placeholder and
                  took every click (Whole-Job Test E2E-03). */}
              <View style={s.inputRow}>
                <TouchableOpacity
                  style={[s.glass, s.attachButton]}
                  onPress={handlePickAttachment}
                  disabled={isPicking || isUploading}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  accessibilityRole="button"
                  accessibilityLabel="Add attachment"
                >
                  <BlurView
                    pointerEvents="none"
                    intensity={40}
                    tint={theme.isDark ? 'dark' : 'light'}
                    style={StyleSheet.absoluteFill}
                  />
                  {isPicking || isUploading ? (
                    <ActivityIndicator size="small" color={theme.primary} />
                  ) : (
                    <MaterialIcons name="add" size={28} color={theme.text} />
                  )}
                </TouchableOpacity>
                <View style={[s.glass, s.inputPill]}>
                  <BlurView
                    pointerEvents="none"
                    intensity={40}
                    tint={theme.isDark ? 'dark' : 'light'}
                    style={StyleSheet.absoluteFill}
                  />
                  <TextInput
                    ref={inputRef}
                    style={s.inlineTextInput}
                    value={inputText}
                    onChangeText={setInputText}
                    onFocus={handleInputFocus}
                    placeholder={
                      replyingTo ? 'Write a reply...' : pendingAttachment ? 'Add a caption...' : 'Message'
                    }
                    placeholderTextColor={theme.textSecondary}
                    multiline
                    // One row on web, not the browser's two (#1217).
                    {...COMPOSER_WEB_ROWS}
                    textAlignVertical="center"
                    accessibilityLabel="Message input field"
                    accessibilityHint="Enter your message to send"
                  />
                  <TouchableOpacity
                    style={s.emojiButton}
                    onPress={handleToggleEmojiPicker}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel={showEmojiPicker ? 'Hide emoji picker' : 'Add emoji'}
                    accessibilityState={{ expanded: showEmojiPicker }}
                  >
                    <MaterialIcons
                      name={showEmojiPicker ? 'keyboard' : 'emoji-emotions'}
                      size={22}
                      color={showEmojiPicker ? theme.primary : theme.textSecondary}
                    />
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[s.sendButton, canSend ? s.sendButtonActive : s.sendButtonDisabled]}
                    onPress={handleSend}
                    disabled={!canSend}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel="Send message"
                    accessibilityState={{ disabled: !canSend }}
                  >
                    <MaterialIcons name="arrow-upward" size={18} color={canSend ? '#FFFFFF' : theme.textSecondary} />
                  </TouchableOpacity>
                </View>
              </View>
            </View>
            )}
            {/* Rendered outside the composer so it spans the full width. */}
            <EmojiPicker
              visible={showEmojiPicker}
              onSelect={handleInsertEmoji}
              onClose={() => setShowEmojiPicker(false)}
            />
          </View>
        )}
      </KeyboardAvoidingScreen>

      {/* Message Actions Modal */}
      <MessageActions
        visible={showActions}
        onClose={() => setShowActions(false)}
        onReply={canReplyToSelectedMessage ? handleReply : undefined}
        onPin={handlePin}
        onCopy={handleCopy}
        onReport={handleReport}
        onBlockUser={handleBlockUser}
        showBlockOption={!conversation.isGroup && !!otherUserId}
        isPinned={selectedMessage?.isPinned}
      />

      {/* Attachment viewer */}
      <AttachmentViewerModal
        visible={viewerAttachment !== null}
        attachment={viewerAttachment}
        onClose={() => setViewerAttachment(null)}
      />

      {/* Report Modal */}
      <ReportModal
        visible={showReportModal}
        onClose={() => {
          setShowReportModal(false)
          setSelectedMessageId(null)
        }}
        contentType="message"
        contentId={selectedMessageId || ''}
        contentTitle="Message"
      />
    </View>
  )
}

export default ChatDetailScreen

/** Names that stand in for a person nobody could look up: never shown as a name. */
const PLACEHOLDER_NAMES = new Set(['', 'unknown', 'your bounty', 'your job'])

/**
 * The chat header's name, or null while it is still being looked up.
 *  - A caller that knows the name (the job thread) passes it, or null while
 *    it resolves.
 *  - Otherwise a 1:1 chat names the other participant from their own profile.
 *    With no other participant known yet (auth still loading) the answer is
 *    null, never the viewer's own profile.
 *  - Once the profile read is done without a username, the conversation's
 *    own name is used unless it is a placeholder.
 *  - With the viewer known and nobody else in the participant list (the
 *    other person deleted the chat on their side, which hides their
 *    participant row, or left Bounty), there is no one to look up: the
 *    conversation's name or "Unknown person", never an endless loading bar
 *    (#1032 review).
 */
export function resolveChatHeaderName(args: {
  headerTitle?: string | null
  isGroup: boolean
  conversationName?: string | null
  otherUserId: string | null
  profileUsername: string | null
  profileLoading: boolean
  /** The signed-in viewer is known, so a missing otherUserId means "nobody else", not "not yet". */
  viewerKnown?: boolean
}): string | null {
  if (args.headerTitle !== undefined) return args.headerTitle?.trim() || null
  const conversationName = args.conversationName?.trim() ?? ''
  const usable = PLACEHOLDER_NAMES.has(conversationName.toLowerCase()) ? null : conversationName
  if (args.isGroup) return usable ?? 'Group chat'
  if (args.profileUsername?.trim()) return args.profileUsername.trim()
  if (!args.otherUserId) return args.viewerKnown ? usable ?? 'Unknown person' : null
  if (args.profileLoading) return null
  return usable ?? 'Unknown person'
}

/** True when the staged attachment can be shown as a thumbnail in the composer. */
function isPreviewableImage(attachment: Attachment): boolean {
  const mime = attachment.mimeType || attachment.mime
  if (mime) return mime.startsWith('image/')
  return getMediaKind(attachment.remoteUri || attachment.uri) === 'image'
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: t.background,
    },
    header: {
      backgroundColor: t.background,
      paddingBottom: 12,
      paddingHorizontal: 16,
      borderBottomWidth: 1,
      borderBottomColor: t.border,
    },
    headerInner: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    backButton: {
      marginRight: 12,
    },
    headerProfile: {
      flexDirection: 'row',
      alignItems: 'center',
      flex: 1,
    },
    headerAvatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      marginRight: 12,
    },
    avatarFallback: {
      backgroundColor: t.surfaceSecondary,
      width: 40,
      height: 40,
      borderRadius: 20,
      justifyContent: 'center',
      alignItems: 'center',
    },
    avatarFallbackText: {
      color: t.primaryLight,
      fontWeight: '600',
      fontSize: 14,
    },
    headerName: {
      fontSize: 17,
      fontWeight: '600',
      color: t.text,
    },
    // Loading bar where the name goes, the height of one line of the name.
    headerNameLoading: {
      height: 18,
      width: 140,
      marginVertical: 2,
      borderRadius: 6,
      backgroundColor: t.surfaceSecondary,
    },
    headerSubtext: {
      fontSize: 14,
      color: t.textDisabled,
      marginTop: 1,
    },
    // Semantic red — preserved across themes
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      marginHorizontal: 16,
      marginTop: 8,
      padding: 12,
      backgroundColor: t.errorTint,
      borderWidth: 1,
      borderColor: t.error,
      borderRadius: 8,
    },
    errorText: {
      fontSize: 15,
      color: t.errorText,
    },
    keyboardAvoidingContainer: {
      flex: 1,
    },
    loadingContainer: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    messageList: {
      paddingHorizontal: 12,
      // Inverted list: top/bottom are swapped on screen.
      paddingTop: 16,
      paddingBottom: 8,
    },
    disclaimer: {
      fontSize: 14,
      lineHeight: 19,
      color: t.textSecondary,
      textAlign: 'center',
      paddingHorizontal: 16,
      paddingTop: 8,
    },
    inputContainer: {
      paddingHorizontal: 12,
      paddingTop: 8,
      // Safe area is handled by KeyboardAvoidingScreen, not here.
      paddingBottom: 10,
      backgroundColor: t.background,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 10,
    },
    // Shared glass surface: frosted fill (BlurView child) + translucent tint,
    // a hairline light rim, and a soft drop shadow.
    glass: {
      overflow: 'hidden',
      // Light mode: solid white pill. (t.text is near-black in light mode, so
      // tinting with it made the composer render dark.)
      backgroundColor: t.isDark ? withAlpha(t.text, 0.08) : '#FFFFFF',
      borderWidth: StyleSheet.hairlineWidth * 2,
      borderColor: t.isDark ? withAlpha(t.text, 0.28) : withAlpha(t.text, 0.12),
      shadowColor: '#000',
      shadowOpacity: t.isDark ? 0.35 : 0.12,
      shadowRadius: 10,
      shadowOffset: { width: 0, height: 4 },
      elevation: 3,
    },
    inputPill: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'flex-end',
      minHeight: 44,
      borderRadius: 22,
      paddingLeft: 16,
      paddingRight: 6,
      paddingVertical: 6,
    },
    attachButton: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emojiButton: {
      marginLeft: 8,
      marginBottom: 4,
      alignSelf: 'flex-end',
    },
    replyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 8,
      paddingVertical: 8,
      paddingRight: 10,
      borderRadius: 12,
      overflow: 'hidden',
      backgroundColor: t.surfaceSecondary,
      borderWidth: 1,
      borderColor: t.border,
    },
    replyBar: {
      width: 3,
      alignSelf: 'stretch',
      marginLeft: 8,
      borderRadius: 2,
      backgroundColor: t.primary,
    },
    replyBody: {
      flex: 1,
      gap: 2,
    },
    replyLabel: {
      fontSize: 14,
      fontWeight: '700',
      color: t.primaryLight,
    },
    replyPreview: {
      fontSize: 14,
      color: t.textSecondary,
    },
    pendingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 8,
      padding: 8,
      borderRadius: 12,
      backgroundColor: t.surfaceSecondary,
      borderWidth: 1,
      borderColor: t.border,
    },
    pendingPreview: {
      width: 44,
      height: 44,
      borderRadius: 8,
      overflow: 'hidden',
      backgroundColor: t.background,
    },
    pendingImage: {
      width: '100%',
      height: '100%',
    },
    pendingFileIcon: {
      width: '100%',
      height: '100%',
      alignItems: 'center',
      justifyContent: 'center',
    },
    pendingName: {
      flex: 1,
      fontSize: 14,
      color: t.text,
    },
    inlineTextInput: {
      // Above the pill's absolute-fill BlurView. react-native-web gives View
      // and Text `position: relative` but not TextInput, and a positioned
      // blur paints over a non-positioned textarea whatever the order.
      // (Native already defaults to relative; this changes nothing there.)
      position: 'relative',
      zIndex: 1,
      flex: 1,
      color: t.text,
      fontSize: 17,
      lineHeight: 22,
      minHeight: 30,
      maxHeight: 120,
      paddingTop: 5,
      paddingBottom: 5,
    },
    sendButton: {
      width: 30,
      height: 30,
      borderRadius: 15,
      marginLeft: 8,
      alignItems: 'center',
      justifyContent: 'center',
      alignSelf: 'flex-end',
    },
    sendButtonActive: {
      backgroundColor: t.primary,
    },
    sendButtonDisabled: {
      opacity: 0.4,
    },
  })
}