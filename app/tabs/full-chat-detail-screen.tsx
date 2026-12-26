'use client';


import { MaterialIcons } from '@expo/vector-icons';
import { Avatar, AvatarFallback, AvatarImage } from 'components/ui/avatar';
import { useRouter } from 'expo-router';
import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import {
 ActivityIndicator,
 Alert,
 FlatList,
 Keyboard,
 ScrollView,
 StyleSheet,
 Text,
 TextInput,
 TouchableOpacity,
 View,
 useWindowDimensions,
} from 'react-native';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AttachmentViewerModal } from '../../components/attachment-viewer-modal';
import { EmojiPicker } from '../../components/EmojiPicker';
import { MessageActions } from '../../components/MessageActions';
import { MessageBubble, type QuotedMessage } from '../../components/MessageBubble';
import { mediaPreviewLabel } from '../../lib/utils/message-media';
import { PinnedMessageHeader } from '../../components/PinnedMessageHeader';
import { ReportModal } from '../../components/ReportModal';
import { TypingIndicator } from '../../components/TypingIndicator';
import { KeyboardAvoidingScreen } from '../../components/ui/keyboard-avoiding';
import { useAttachmentUpload } from '../../hooks/use-attachment-upload';
import { useMarkChatRead } from '../../hooks/useMarkChatRead';
import { useMessages } from '../../hooks/useMessages';
import { useNormalizedProfile } from '../../hooks/useNormalizedProfile';
import { useTypingIndicator } from '../../hooks/useSocketStub';
import { useValidUserId } from '../../hooks/useValidUserId';
import { useMessageDraft } from '../../hooks/useMessageDraft';
import { blockingService } from '../../lib/services/blocking-service';
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from '../../lib/services/private-media';
import { generateInitials } from '../../lib/services/supabase-messaging';
import type { Attachment, FullConversation, Message } from '../../lib/types';
import { getValidAvatarUrl } from '../../lib/utils/avatar-utils';
import { getMediaKind, getMediaMimeType, mediaFileName } from '../../lib/utils/message-media';
import { chatContactAllowed } from '../../lib/services/chat-contact-service';
import { messagingStrings } from '../../lib/strings/messaging';
import { describeChatContactBlock } from '../../lib/utils/chat-contact-rules';
import { ChatSafetyWarning } from '../../components/chat-safety-warning';
import { useChatSendProtection, useChatSendScope } from '../../hooks/use-chat-send-protection';
import { detectOffPlatformRisk, latestIncomingRisk } from '../../lib/utils/off-platform-risk';
import { COMPOSER_WEB_ROWS } from '../../lib/web/composer-input';
import { showToast } from '../../lib/toast';
import {
 jobLabelBreaks,
 pickerOptions,
 visibleJobLabelBreaks,
 resolveChatSendTarget,
 type JobChatThread,
 type PlainChatThread,
} from '../../lib/messaging/job-chat-target';
import { JOB_CHAT_COPY } from '../../lib/utils/job-chat-copy';
import { isServerMessage } from '../../lib/utils/hired-phase';


interface ChatDetailScreenProps {
 conversation: FullConversation;
 /** Each job shared with this person, with its own thread. */
 jobThreads?: JobChatThread[];
 /** Conversations with them that aren't about a job. */
 plainThreads?: PlainChatThread[];
 onBack?: () => void;
}

const NO_JOBS: JobChatThread[] = [];
const NO_PLAIN: PlainChatThread[] = [];


export function FullChatDetailScreen({
 conversation,
 jobThreads = NO_JOBS,
 plainThreads = NO_PLAIN,
 onBack,
}: ChatDetailScreenProps) {
 const router = useRouter();
 const insets = useSafeAreaInsets();
 const { theme } = useAppThemeContext();
 const s = useMemo(() => makeStyles(theme), [theme]);


 const currentUserId = useValidUserId();


 // Where a message goes (lib/messaging/job-chat-target.ts): a job's own
 // thread, never "whichever thread changed last". With two or more jobs
 // going there is no default until the viewer picks one this visit.
 const [chosenConversationId, setChosenConversationId] = useState<string | null>(null);
 const [jobPicker, setJobPicker] = useState<null | 'send' | 'change'>(null);
 const [sendAfterPick, setSendAfterPick] = useState(false);
 const sendTarget = useMemo(
   () => resolveChatSendTarget({ jobs: jobThreads, plain: plainThreads, chosenConversationId }),
   [jobThreads, plainThreads, chosenConversationId]
 );
 const sendConversationId =
   sendTarget.mode === 'fixed'
     ? sendTarget.conversationId
     : sendTarget.mode === 'none'
       ? conversation.realConversationId
       : null;
 // Read live: the send target, or (no job chosen yet) the newest thread.
 const liveConversationId = sendConversationId ?? conversation.realConversationId;
 const jobOptions = useMemo(() => pickerOptions(jobThreads), [jobThreads]);
 const { height: windowHeight } = useWindowDimensions();


 const {
   messages: newMessages,
   sendMessage,
   pinMessage,
   unpinMessage,
   copyMessage,
   retryMessage,
   pinnedMessage,
   error: sendError,
   loadError,
   dismissError,
   refresh: refreshLive,
 } = useMessages(liveConversationId);
 // The history above came with the route; a failed read of the live thread
 // only means the newest messages may be missing.
 const bannerError = sendError ?? (loadError ? "We couldn't load the newest messages." : null);


 // Merge static history (all past conversations) with live reactive messages
 const mergedMessages = useMemo(() => {
   const existingIds = new Set(conversation.messages.map(m => m.id));
   return [
     ...conversation.messages,
     ...newMessages.filter(m => !existingIds.has(m.id)),
   ];
 }, [conversation.messages, newMessages]);
 useMarkChatRead({
   conversationId: conversation.realConversationId,
   messages: mergedMessages,
   userId: currentUserId,
 });


 const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
 const [showActions, setShowActions] = useState(false);
 const [showReportModal, setShowReportModal] = useState(false);
 const [inputText, setInputText] = useMessageDraft(currentUserId, conversation.id);
 // Attachment staged in the composer: already uploaded, not yet sent, so the
 // user can add a caption (or back out) before it goes to the thread.
 const [pendingAttachment, setPendingAttachment] = useState<Attachment | null>(null);
 const [showEmojiPicker, setShowEmojiPicker] = useState(false);
 const [viewerAttachment, setViewerAttachment] = useState<Attachment | null>(null);
 // Message quoted by the reply being composed, shown above the input.
 const [replyingTo, setReplyingTo] = useState<Message | null>(null);
 // Briefly emphasised after jumping to it from a reply's quote.
 const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
 const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
 const inputRef = useRef<TextInput>(null);
 const sendInFlight = useRef(false);


 const listRef = useRef<FlatList<Message>>(null);
 // The list is `inverted`, so it opens on the newest message with no scroll
 // choreography: index 0 is the bottom of the screen. Data is therefore
 // newest-first; `mergedMessages` stays oldest-first for everything else.
 const listData = useMemo(() => [...mergedMessages].reverse(), [mergedMessages]);
 const typingUsersRef = useTypingIndicator(liveConversationId);
 const confirmSend = useChatSendProtection(liveConversationId);
 const captureSendScope = useChatSendScope(liveConversationId);
 // "About: [job]" above the first message and wherever the job changes, except
 // when it would only repeat the composer's "About" chip (#1217).
 const chipBountyId = sendTarget.mode === 'fixed' ? sendTarget.job?.bountyId : null;
 const jobLabels = useMemo(
   () => visibleJobLabelBreaks(jobLabelBreaks(mergedMessages, jobThreads), chipBountyId),
   [mergedMessages, jobThreads, chipBountyId]
 );
 const composerRisk = useMemo(() => detectOffPlatformRisk(inputText), [inputText]);
 // A boolean, so the list footer below changes only when the warning appears or goes.
 const composerWarns = !!composerRisk;
 const incomingRisk = useMemo(() => latestIncomingRisk(mergedMessages,
   message => currentUserId !== null && message.senderId !== currentUserId &&
     (!message.conversationId || message.conversationId === conversation.realConversationId ||
       !!conversation.backingConversationIds?.includes(message.conversationId))
 ), [mergedMessages, currentUserId, conversation.realConversationId, conversation.backingConversationIds]);


 // Wait for currentUserId to resolve before picking a participant — while
 // auth is still loading, currentUserId is null and `!== null` matches every
 // id, which could resolve to the current user's own id.
 const otherUserId =
   !conversation.isGroup && conversation.participantIds && currentUserId
     ? conversation.participantIds.find(id => id !== currentUserId)
     : null;


 const { profile: otherUserProfile } = useNormalizedProfile(otherUserId || undefined);


 const displayName =
   !conversation.isGroup && otherUserProfile?.username
     ? otherUserProfile.username
     : conversation.name;


 const avatarUrl =
   !conversation.isGroup && otherUserProfile?.avatar
     ? otherUserProfile.avatar
     : conversation.avatar;
 const validAvatarUrl = getValidAvatarUrl(avatarUrl);


 const initials = generateInitials(
   otherUserProfile?.username,
   otherUserProfile?.name
 );


 const handleSendMessage = async (
   text: string,
   mediaUrl?: string | null,
   replyTo?: string | null
 ) => {
   if (!(await sendMessage(text, mediaUrl, replyTo))) {
     throw new Error('Failed to send message');
   }
   // Offset 0 is the newest message in an inverted list.
   setTimeout(() => listRef.current?.scrollToOffset({ offset: 0, animated: true }), 100);
 };


 const { pickAttachment, isPicking, isUploading } = useAttachmentUpload({
   bucket: PRIVATE_MEDIA_BUCKET,
   // Every thread here is between the same two people, so with no job chosen
   // yet the newest one lets in exactly the right person.
   folder: privateMediaFolder('messages', liveConversationId, currentUserId),
   allowsMultiple: false,
   // A device-local cache key can't be opened by the recipient, so never send
   // one as an attachment.
   requireRemote: true,
 });


 const handlePickAttachment = async () => {
   setShowEmojiPicker(false);
   // Photos and files wait until a hired job's money is held (20261219120000).
   // Say so before picking, so nothing is uploaded that can't be sent.
   if (liveConversationId && (await chatContactAllowed(liveConversationId)) === false) {
     Alert.alert(messagingStrings.attachmentsLockedTitle, describeChatContactBlock(['attachment']));
     return;
   }
   const uploaded = await pickAttachment();
   if (!uploaded || uploaded.length === 0) return;
   // Stage it in the composer rather than firing it off immediately, so a
   // caption can be attached and the wrong photo can be removed.
   setPendingAttachment(uploaded[0]);
 };


 const handleSend = async () => {
   if (sendInFlight.current) return;
   // Two or more jobs going and none chosen: ask which, keeping what was
   // typed. Picking one sends it (handlePickJob).
   if (!sendConversationId) {
     if (inputText.trim() || pendingAttachment?.remoteUri) setJobPicker('send');
     return;
   }
   const textToSend = inputText.trim();
   const attachment = pendingAttachment;
   // Only ever send the remote URL — `requireRemote` guarantees one exists on
   // a staged attachment, and a local file:// path would be a dead link for
   // the recipient.
   const mediaUrl = attachment?.remoteUri ?? null;
   const quoted = replyingTo;
   if (!textToSend && !mediaUrl) return;
   sendInFlight.current = true;
   const isCurrentSend = captureSendScope();
   try {
     if (!await confirmSend(textToSend, { hasAttachment: !!mediaUrl }) || !isCurrentSend()) return;
     setInputText('');
     setPendingAttachment(null);
     setReplyingTo(null);
     setShowEmojiPicker(false);
     await handleSendMessage(textToSend, mediaUrl, quoted?.id ?? null);
   } catch {
     // Restore the composer so nothing the user typed or picked is lost.
     if (isCurrentSend()) {
       setInputText(inputText);
       setPendingAttachment(attachment);
       setReplyingTo(quoted);
     }
   } finally {
     sendInFlight.current = false;
   }
 };


 // The send waiting on "Which job?" runs once the chosen thread is the one
 // useMessages sends to (the render after the pick).
 const handleSendRef = useRef(handleSend);
 handleSendRef.current = handleSend;
 useEffect(() => {
   if (!sendAfterPick || !sendConversationId) return;
   setSendAfterPick(false);
   void handleSendRef.current();
 }, [sendAfterPick, sendConversationId]);

 const handlePickJob = (conversationId: string) => {
   setChosenConversationId(conversationId);
   if (jobPicker === 'send') setSendAfterPick(true);
   setJobPicker(null);
 };


 const handleInsertEmoji = useCallback((emoji: string) => {
   setInputText(prev => prev + emoji);
 }, [setInputText]);

 const handleRetry = useCallback(async (messageId: string) => {
   const refused = await retryMessage(messageId);
   // Refused for contact details: back in the composer to edit.
   if (refused) setInputText(prev => (prev.trim() ? `${prev}\n${refused}` : refused));
 }, [retryMessage, setInputText]);


 // Focusing the composer means "I want to write" -- bring the thread back to
 // the newest message (offset 0 in the inverted list) if the viewer had
 // scrolled up through history.
 const handleInputFocus = useCallback(() => {
   setShowEmojiPicker(false);
   listRef.current?.scrollToOffset({ offset: 0, animated: true });
 }, []);

 const handleToggleEmojiPicker = useCallback(() => {
   setShowEmojiPicker(prev => {
     // Close the system keyboard first; otherwise it and the picker stack and
     // push the composer off-screen.
     if (!prev) Keyboard.dismiss();
     return !prev;
   });
 }, []);


 const handleMediaPress = useCallback((mediaUrl: string) => {
   setViewerAttachment({
     id: mediaUrl,
     name: mediaFileName(mediaUrl),
     uri: mediaUrl,
     remoteUri: mediaUrl,
     mimeType: getMediaMimeType(mediaUrl),
   });
 }, []);


 const handleLongPress = useCallback((messageId: string) => {
   setSelectedMessageId(messageId);
   setShowActions(true);
 }, []);


 const handleReply = () => {
   if (!selectedMessageId) return;
   const message = mergedMessages.find(m => m.id === selectedMessageId);
   if (!message) return;
   setReplyingTo(message);
   setShowEmojiPicker(false);
   // Bring the keyboard up so the reply can be typed straight away.
   setTimeout(() => inputRef.current?.focus(), 50);
 };


 const senderLabelFor = useCallback(
   (senderId: string) => {
     if (currentUserId !== null && senderId === currentUserId) return 'You';
     return conversation.isGroup ? 'Group member' : displayName;
   },
   [currentUserId, conversation.isGroup, displayName]
 );


 // Resolve each reply's quoted message from the merged thread. If the
 // original is no longer available, skip rendering the quote until reply
 // metadata exists.
 const quotesById = useMemo(() => {
   const byId = new Map(mergedMessages.map(m => [m.id, m] as const));
   const quotes = new Map<string, QuotedMessage>();
   for (const m of mergedMessages) {
     if (!m.replyTo) continue;
     const original = byId.get(m.replyTo);
     if (!original) continue;
     quotes.set(m.id, {
       id: original.id,
       senderLabel: senderLabelFor(original.senderId),
       text: original.text,
       mediaUrl: original.mediaUrl,
     });
   }
   return quotes;
 }, [mergedMessages, senderLabelFor]);


 const handleQuotePress = useCallback(
   (messageId: string) => {
     const index = listData.findIndex(m => m.id === messageId);
     if (index === -1) return;
     listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
     setHighlightedMessageId(messageId);
     if (highlightTimer.current) clearTimeout(highlightTimer.current);
     highlightTimer.current = setTimeout(() => setHighlightedMessageId(null), 1600);
   },
   [listData]
 );


 useEffect(
   () => () => {
     if (highlightTimer.current) clearTimeout(highlightTimer.current);
   },
   []
 );


 const handlePin = async () => {
   if (!selectedMessageId) return;
   const message = mergedMessages.find(m => m.id === selectedMessageId);
   if (message?.isPinned) {
     await unpinMessage(selectedMessageId);
   } else {
     await pinMessage(selectedMessageId);
   }
 };


 const handleCopy = async () => {
   if (!selectedMessageId) return;
   if (await copyMessage(selectedMessageId)) showToast({ message: 'Message copied to clipboard' });
 };


 const handleReport = () => {
   if (!selectedMessageId) return;
   setShowActions(false);
   setShowReportModal(true);
 };


 const handleBlockUser = () => {
   setShowActions(false);
   if (!otherUserId || conversation.isGroup) return;
   Alert.alert(
     'Block User',
     `Block ${displayName}? They won't be able to message you again.`,
     [
       { text: 'Cancel', style: 'cancel' },
       {
         text: 'Block',
         style: 'destructive',
         onPress: async () => {
           const result = await blockingService.blockUser(otherUserId);
           if (result.success) {
             showToast({ message: `${displayName} has been blocked.` });
             onBack?.();
           } else {
             Alert.alert("Something went wrong", result.error || 'Failed to block user');
           }
         },
       },
     ]
   );
 };


 const handlePinnedMessagePress = () => {
   if (!pinnedMessage) return;
   const index = listData.findIndex(m => m.id === pinnedMessage.id);
   if (index !== -1) {
     listRef.current?.scrollToIndex({ index, animated: true });
   }
 };


 const renderMessage = useCallback(
   ({ item: message }: { item: Message }) => {
     const label = jobLabels.get(message.id);
     // "Applied to this bounty.", "Accepted the application.": the server's
     // record of a step, not something this person typed, so a centred line
     // rather than a bubble in their name (#1217; isServerMessage).
     const bubble = isServerMessage(message) ? (
       <View style={s.serverRow} testID="chat-server-event">
         <Text style={s.serverText}>{message.text}</Text>
       </View>
     ) : (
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
     );
     if (!label) return bubble;
     const text = label.kind === 'job' ? JOB_CHAT_COPY.about(label.title) : JOB_CHAT_COPY.aboutNoJob;
     return (
       <View>
         <View style={s.jobLabelRow} testID="chat-job-label">
           <Text
             style={s.jobLabel}
             accessibilityRole="header"
             accessibilityLabel={label.kind === 'job' ? JOB_CHAT_COPY.aboutA11y(label.title) : text}
           >
             {text}
           </Text>
         </View>
         {bubble}
       </View>
     );
   },
   [
     jobLabels,
     s.jobLabelRow,
     s.jobLabel,
     s.serverRow,
     s.serverText,
     handleLongPress,
     handleRetry,
     handleMediaPress,
     handleQuotePress,
     currentUserId,
     quotesById,
     highlightedMessageId,
   ]
 );


 // Rendered as ListHeaderComponent: in an inverted list the header sits at
 // the bottom, under the newest message. Stable identity so FlatList doesn't
 // remount it on every render (e.g. every keystroke in the composer).
 const renderFooter = useCallback(() => {
   const isTyping = typingUsersRef.current && typingUsersRef.current.size > 0;
   return (
     <View>
       {isTyping && <TypingIndicator userName={conversation.name} />}
       {incomingRisk ? (
         // While the composer shows its own warning, only the Report link
         // stays here: the same notice twice crowded out the messages (#1111).
         <ChatSafetyWarning risk={incomingRisk.risk} reportOnly={composerWarns} onReport={() => {
           setSelectedMessageId(incomingRisk.message.id);
           setShowReportModal(true);
         }} />
       ) : (
         <Text style={s.disclaimer} accessibilityRole="text">
           {messagingStrings.offPlatformDisclaimer}
         </Text>
       )}
     </View>
   );
 }, [typingUsersRef, conversation.name, s.disclaimer, incomingRisk, composerWarns]);




 const selectedMessage = mergedMessages.find(m => m.id === selectedMessageId);
 const canReplyToSelectedMessage =
   !!selectedMessage && selectedMessage.status !== 'sending' && selectedMessage.status !== 'failed';
 // A staged attachment is enough on its own — an image with no caption is a
 // perfectly valid message.
 const canSend = inputText.trim().length > 0 || !!pendingAttachment?.remoteUri;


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
               router.push(`/profile/${otherUserId}`);
             }
           }}
           disabled={!otherUserId || conversation.isGroup}
           style={s.headerProfile}
           accessibilityRole={!otherUserId || conversation.isGroup ? undefined : "button"}
           accessibilityLabel={!otherUserId || conversation.isGroup ? undefined : `View ${displayName}'s profile`}
         >
           <Avatar style={s.headerAvatar}>
             <AvatarImage
               src={validAvatarUrl}
               alt={displayName}
             />
             <AvatarFallback style={s.avatarFallback}>
               <Text style={s.avatarFallbackText}>{initials}</Text>
             </AvatarFallback>
           </Avatar>
           <View>
             <Text style={s.headerName} numberOfLines={1}>{displayName}</Text>
             {conversation.isGroup && (
               <Text style={s.headerSubtext}>
                 {conversation.participantIds?.length || 0} members
               </Text>
             )}
           </View>
         </TouchableOpacity>
       </View>
     </View>


     {/* Pinned Message Header */}
     {pinnedMessage && (
       <PinnedMessageHeader
         text={pinnedMessage.text}
         onPress={handlePinnedMessagePress}
         onDismiss={() => unpinMessage(pinnedMessage.id)}
       />
     )}


     {/* Error banner */}
     {bannerError && (
       <View style={s.errorBanner} accessibilityRole="alert">
         <Text style={[s.errorText, { flex: 1 }]}>{bannerError}</Text>
         {sendError ? (
           <TouchableOpacity
             onPress={dismissError}
             hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
             accessibilityRole="button"
             accessibilityLabel="Dismiss"
           >
             <MaterialIcons name="close" size={18} color={theme.errorText} />
           </TouchableOpacity>
         ) : (
           <TouchableOpacity
             onPress={() => void refreshLive()}
             hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
             accessibilityRole="button"
           >
             <Text style={[s.errorText, { fontWeight: '600' }]}>Try again</Text>
           </TouchableOpacity>
         )}
       </View>
     )}


     {/* Messages and Input. This screen is a full-bleed Stack route with no
         bottom nav under it, so the composer docks to the very bottom edge:
         `offset={insets.bottom}` makes KeyboardAvoidingScreen pad exactly the
         home-indicator area while the keyboard is closed and exactly the
         keyboard's overlap while it is open -- never both, so there is no
         gap above the keyboard and no dead space below the composer. */}
     <KeyboardAvoidingScreen style={s.keyboardAvoidingContainer} offset={insets.bottom}>
       <View style={{ flex: 1 }}>
         <FlatList
           ref={listRef}
           data={listData}
           inverted
           renderItem={renderMessage}
           keyExtractor={item => item.id}
           contentContainerStyle={s.messageList}
           ListHeaderComponent={renderFooter}
           maxToRenderPerBatch={20}
           initialNumToRender={15}
           windowSize={10}
           // Follow new messages while the viewer is at (or within 80px of)
           // the bottom; hold their place if they have scrolled up to read.
           maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 80 }}
           onScrollToIndexFailed={info => {
             const wait = new Promise(resolve => setTimeout(resolve, 500));
             wait.then(() => {
               listRef.current?.scrollToIndex({ index: info.index, animated: true });
             });
           }}
         />


         {/* Message Input */}
         <View style={s.inputContainer}>
           <ChatSafetyWarning risk={composerRisk} />
           {/* Which job this message is about: asked, or shown with a way to change it. */}
           {jobPicker ? (
             // Scrolls within half the screen, so at large text sizes the
             // typed message and "Not now" stay on screen.
             <ScrollView
               style={[s.jobPicker, { maxHeight: Math.max(220, Math.round(windowHeight * 0.5)) }]}
               contentContainerStyle={s.jobPickerContent}
               testID="chat-which-job"
             >
               <Text style={s.jobPickerTitle} accessibilityRole="header">
                 {JOB_CHAT_COPY.whichJob}
               </Text>
               <Text style={s.jobPickerHint}>{JOB_CHAT_COPY.whichJobHint}</Text>
               {jobOptions.map(job => (
                 <TouchableOpacity
                   key={job.conversationId}
                   style={[s.jobOption, job.conversationId === sendConversationId && s.jobOptionCurrent]}
                   onPress={() => handlePickJob(job.conversationId)}
                   accessibilityRole="button"
                   accessibilityState={{ selected: job.conversationId === sendConversationId }}
                   testID={`chat-job-option-${job.bountyId}`}
                 >
                   <Text style={s.jobOptionText} numberOfLines={3}>{job.title}</Text>
                 </TouchableOpacity>
               ))}
               <TouchableOpacity
                 style={s.jobPickerCancel}
                 onPress={() => setJobPicker(null)}
                 accessibilityRole="button"
               >
                 <Text style={s.jobPickerCancelText}>{JOB_CHAT_COPY.notNow}</Text>
               </TouchableOpacity>
             </ScrollView>
           ) : sendTarget.mode === 'ask' ? (
             <TouchableOpacity
               style={s.jobChip}
               onPress={() => setJobPicker('change')}
               accessibilityRole="button"
               testID="chat-job-chip"
             >
               <MaterialIcons name="work-outline" size={20} color={theme.primaryLight} />
               <Text style={s.jobChipText} numberOfLines={4}>{JOB_CHAT_COPY.chooseJob}</Text>
             </TouchableOpacity>
           ) : sendTarget.mode === 'fixed' && sendTarget.job ? (
             <TouchableOpacity
               style={s.jobChip}
               onPress={() => setJobPicker('change')}
               disabled={jobOptions.length < 2}
               accessibilityRole={jobOptions.length < 2 ? 'text' : 'button'}
               accessibilityHint={jobOptions.length < 2 ? undefined : JOB_CHAT_COPY.change}
               testID="chat-job-chip"
             >
               <MaterialIcons name="work-outline" size={20} color={theme.primaryLight} />
               <Text style={s.jobChipText} numberOfLines={4}>{JOB_CHAT_COPY.about(sendTarget.job.title)}</Text>
               {jobOptions.length >= 2 ? <Text style={s.jobChipAction}>{JOB_CHAT_COPY.change}</Text> : null}
             </TouchableOpacity>
           ) : null}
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
           <View style={s.inputRow}>
             <TouchableOpacity
               style={s.attachButton}
               onPress={handlePickAttachment}
               disabled={isPicking || isUploading}
               hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
               accessibilityRole="button"
               accessibilityLabel="Add attachment"
             >
               {isPicking || isUploading ? (
                 <ActivityIndicator size="small" color={theme.primary} />
               ) : (
                 <MaterialIcons name="attach-file" size={20} color={theme.textDisabled} />
               )}
             </TouchableOpacity>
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
                 size={20}
                 color={showEmojiPicker ? theme.primary : theme.textDisabled}
               />
             </TouchableOpacity>
             <TextInput
               ref={inputRef}
               style={s.inlineTextInput}
               value={inputText}
               onChangeText={setInputText}
               onFocus={handleInputFocus}
               placeholder={
                 replyingTo ? 'Write a reply...' : pendingAttachment ? 'Add a caption...' : 'Type a message...'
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
               style={[s.sendButton, !canSend && s.sendButtonDisabled]}
               onPress={handleSend}
               disabled={!canSend}
               hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
               accessibilityRole="button"
               accessibilityLabel="Send message"
               accessibilityState={{ disabled: !canSend }}
             >
               <MaterialIcons name="send" size={20} color={theme.primary} />
             </TouchableOpacity>
           </View>
         </View>
         {/* Rendered outside the composer so it spans the full width. */}
         <EmojiPicker
           visible={showEmojiPicker}
           onSelect={handleInsertEmoji}
           onClose={() => setShowEmojiPicker(false)}
         />
       </View>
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
         setShowReportModal(false);
         setSelectedMessageId(null);
       }}
       contentType="message"
       contentId={selectedMessageId || ''}
       contentTitle="Message"
     />
   </View>
 );
}


export default FullChatDetailScreen;



/** True when the staged attachment can be shown as a thumbnail in the composer. */
function isPreviewableImage(attachment: Attachment): boolean {
  const mime = attachment.mimeType || attachment.mime;
  if (mime) return mime.startsWith('image/');
  return getMediaKind(attachment.remoteUri || attachment.uri) === 'image';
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
     fontSize: 16,
     fontWeight: '600',
     color: t.text,
   },
   headerSubtext: {
     fontSize: 12,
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
     fontSize: 13,
     color: t.errorText,
   },
   keyboardAvoidingContainer: {
     flex: 1,
   },
   messageList: {
     paddingHorizontal: 12,
     // Inverted list: top/bottom are swapped on screen.
     paddingTop: 16,
     paddingBottom: 8,
   },
   disclaimer: {
     fontSize: 12,
     lineHeight: 16,
     color: t.textSecondary,
     textAlign: 'center',
     paddingHorizontal: 16,
     paddingTop: 8,
   },
   inputContainer: {
     paddingHorizontal: 12,
     paddingTop: 10,
     // Safe area is handled by KeyboardAvoidingScreen, not here.
     paddingBottom: 10,
     backgroundColor: t.background,
     borderTopWidth: 1,
     borderTopColor: t.border,
   },
   inputRow: {
     flexDirection: 'row',
     alignItems: 'flex-end',
     backgroundColor: t.surfaceSecondary,
     borderRadius: 20,
     paddingHorizontal: 16,
     paddingVertical: 10,
     borderWidth: 1,
     borderColor: t.border,
     minHeight: 48,
   },
   emojiButton: {
     marginRight: 8,
     marginBottom: 2,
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
     fontSize: 12,
     fontWeight: '700',
     color: t.primaryLight,
   },
   replyPreview: {
     fontSize: 13,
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
     fontSize: 13,
     color: t.text,
   },
   attachButton: {
     marginRight: 8,
     marginBottom: 2,
     alignSelf: 'flex-end',
   },
   inlineTextInput: {
     flex: 1,
     color: t.text,
     fontSize: 15,
     lineHeight: 20,
     minHeight: 28,
     maxHeight: 120,
     paddingTop: 4,
     paddingBottom: 4,
   },
   sendButton: {
     marginLeft: 8,
     marginBottom: 2,
     padding: 6,
     alignSelf: 'flex-end',
   },
   sendButtonDisabled: {
     opacity: 0.4,
   },
   jobLabelRow: {
     alignItems: 'center',
     marginTop: 12,
     marginBottom: 6,
   },
   serverRow: {
     alignItems: 'center',
     marginVertical: 6,
     paddingHorizontal: 24,
   },
   serverText: {
     fontSize: 13,
     lineHeight: 18,
     color: t.textSecondary,
     textAlign: 'center',
   },
   jobLabel: {
     fontSize: 14,
     fontWeight: '700',
     color: t.textSecondary,
     paddingHorizontal: 12,
     paddingVertical: 4,
     borderRadius: 12,
     overflow: 'hidden',
     backgroundColor: t.surfaceSecondary,
     textAlign: 'center',
   },
   // Wraps: on a narrow screen or at large text "Change" drops below the
   // job's name instead of squeezing it.
   jobChip: {
     flexDirection: 'row',
     flexWrap: 'wrap',
     alignItems: 'center',
     gap: 8,
     minHeight: 48,
     marginBottom: 8,
     paddingHorizontal: 12,
     paddingVertical: 8,
     borderRadius: 12,
     borderWidth: 1,
     borderColor: t.border,
     backgroundColor: t.surfaceSecondary,
   },
   jobChipText: {
     flexGrow: 1,
     flexShrink: 1,
     flexBasis: 160,
     fontSize: 16,
     fontWeight: '600',
     color: t.text,
   },
   jobChipAction: {
     fontSize: 16,
     fontWeight: '700',
     color: t.primaryLight,
   },
   jobPicker: {
     flexGrow: 0,
     marginBottom: 8,
     borderRadius: 16,
     borderWidth: 1,
     borderColor: t.border,
     backgroundColor: t.surfaceSecondary,
   },
   jobPickerContent: {
     gap: 8,
     padding: 12,
   },
   jobPickerTitle: {
     fontSize: 18,
     fontWeight: '700',
     color: t.text,
   },
   jobPickerHint: {
     fontSize: 15,
     color: t.textSecondary,
   },
   jobOption: {
     minHeight: 56,
     justifyContent: 'center',
     paddingHorizontal: 16,
     paddingVertical: 10,
     borderRadius: 12,
     borderWidth: 1,
     borderColor: t.primary,
     backgroundColor: t.background,
   },
   jobOptionCurrent: {
     borderWidth: 2,
   },
   jobOptionText: {
     fontSize: 17,
     fontWeight: '600',
     color: t.text,
   },
   jobPickerCancel: {
     minHeight: 48,
     alignItems: 'center',
     justifyContent: 'center',
   },
   jobPickerCancelText: {
     fontSize: 16,
     fontWeight: '600',
     color: t.textSecondary,
   },
 })
}
