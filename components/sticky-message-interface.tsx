import { MaterialIcons } from '@expo/vector-icons';
import { cn } from 'lib/utils';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Animated, FlatList, KeyboardAvoidingView, Modal, NativeScrollEvent, NativeSyntheticEvent, Platform, Pressable, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getBottomNavKeyboardOffset } from '../lib/constants/navigation';
import { useHapticFeedback } from '../lib/haptic-feedback';
import { useAccessibleAnimation } from '../hooks/use-accessible-animation';
import { useChatSendProtection, useChatSendScope } from '../hooks/use-chat-send-protection';
import { detectOffPlatformRisk, latestIncomingRisk } from '../lib/utils/off-platform-risk';
import { ChatSafetyWarning } from './chat-safety-warning';
import { TrustSafetyNotice } from './ui/trust-safety-notice';
import { trustSafetyStrings } from '../lib/strings/trust-safety';
import { ReportModal } from './ReportModal';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import { withAlpha } from '../lib/utils';

export interface ChatMessage {
  id: string;
  text: string;
  isUser: boolean;
  createdAt: number; // epoch ms
  status?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
}

interface StickyMessageInterfaceProps {
  conversationId?: string;
  messages: ChatMessage[];
  onSend: (text: string) => void | Promise<void>;
  isSending?: boolean;
  placeholder?: string;
  topInset?: number;
  bottomInset?: number;
  accentColor?: string; // defaults to emerald
  isOtherUserTyping?: boolean; // for typing indicator
  onTypingChange?: (isTyping: boolean) => void; // notify parent when user starts/stops typing
  typingTimeout?: number; // milliseconds to wait before stopping typing indicator (default: 2000)
}

/**
 * Reusable sticky messaging interface: scrollable message list with pinned composer.
 * Keeps Bounty aesthetic: emerald background, rounded bubbles, subtle translucency.
 * Features: animated message entry, read receipts, typing indicators.
 */
export const StickyMessageInterface: React.FC<StickyMessageInterfaceProps> = ({
  conversationId,
  messages,
  onSend,
  isSending = false,
  placeholder = 'Message',
  topInset = 0,
  bottomInset = 0,
  accentColor = '#008E2A',
  isOtherUserTyping = false,
  onTypingChange,
  typingTimeout = 2000,
}) => {
  const { theme } = useAppThemeContext();
  const [text, setText] = useState('');
  const listRef = useRef<FlatList<ChatMessage>>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [expanded, setExpanded] = useState(false); // controls typing modal
  const expandedInputRef = useRef<TextInput | null>(null);
  const sendInFlight = useRef(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { triggerHaptic } = useHapticFeedback()
  const insets = useSafeAreaInsets()
  const confirmSend = useChatSendProtection(conversationId);
  const captureSendScope = useChatSendScope(conversationId);
  const composerRisk = useMemo(() => detectOffPlatformRisk(text), [text]);
  const incomingRisk = useMemo(() => latestIncomingRisk(messages, message => !message.isUser), [messages]);
  const [reportMessageId, setReportMessageId] = useState<string | null>(null);

  const effectiveBottomInset = Math.max(bottomInset || 0, getBottomNavKeyboardOffset(insets.bottom))


  useEffect(() => {
    if (atBottom) {
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
    }
  }, [messages, atBottom]);

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || isSending || sendInFlight.current) return;
    sendInFlight.current = true;
    const isCurrentSend = captureSendScope();
    try {
      if (!await confirmSend(trimmed) || !isCurrentSend()) return;
      triggerHaptic('medium'); // Medium haptic for sending message
      await onSend(trimmed);
      if (!isCurrentSend()) return;
      setText('');
      if (expanded) setExpanded(false);
      // Stop typing when message is sent
      if (onTypingChange) {
        onTypingChange(false);
      }
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
    } catch {
      if (isCurrentSend()) Alert.alert("Couldn't send", 'Check your connection and try again. Your message is still here.');
    } finally {
      sendInFlight.current = false;
    }
  };

  const handleTextChange = (newText: string) => {
    setText(newText);
    
    // Notify parent about typing status
    if (onTypingChange) {
      if (newText.length > 0) {
        onTypingChange(true);
        
        // Reset timeout - if user stops typing for configured duration, mark as stopped
        if (typingTimeoutRef.current) {
          clearTimeout(typingTimeoutRef.current);
        }
        typingTimeoutRef.current = setTimeout(() => {
          onTypingChange(false);
        }, typingTimeout);
      } else {
        onTypingChange(false);
        if (typingTimeoutRef.current) {
          clearTimeout(typingTimeoutRef.current);
          typingTimeoutRef.current = null;
        }
      }
    }
  };

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    setAtBottom(distanceFromBottom < 24); // threshold
  };

  const renderItem = ({ item, index }: { item: ChatMessage; index: number }) => {
    // Only animate messages added in the last 500ms
    const isNewMessage = Date.now() - item.createdAt < 500;
    
    return (
      <AnimatedMessage 
        message={item} 
        isNewMessage={isNewMessage}
      />
    );
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.select({ ios: 'padding', android: undefined })}>
      <View className="flex-1">
        <FlatList
          ref={listRef}
          data={messages}
          renderItem={renderItem}
          keyExtractor={(m) => m.id}
          contentContainerStyle={{ paddingTop: topInset + 8, paddingBottom: composerHeight ? composerHeight + 16 : effectiveBottomInset + 110, paddingHorizontal: 12 }}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}
          ListFooterComponent={<>
            {isOtherUserTyping && <TypingIndicator />}
            {incomingRisk ? (
              <ChatSafetyWarning risk={incomingRisk.risk} onReport={() => setReportMessageId(incomingRisk.message.id)} />
            ) : <TrustSafetyNotice message={trustSafetyStrings.general} />}
          </>}
        />

        {/* Sticky composer */}
        <View className="absolute left-0 right-0" style={{ bottom: 0, paddingBottom: effectiveBottomInset }} onLayout={event => setComposerHeight(event.nativeEvent.layout.height)}>
          <View className="px-3 pb-3">
            {!expanded && <ChatSafetyWarning risk={composerRisk} />}
            <View className="flex-row items-end gap-2 bg-[#2A2E35] rounded-2xl px-3 pt-2 pb-2 border border-[#454952]">
              <TouchableOpacity accessibilityLabel="Add" accessibilityRole="button" className="h-9 w-9 rounded-full bg-[#454952] items-center justify-center mt-auto">
                <MaterialIcons name="add" size={22} color={theme.text} />
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" style={{ flex: 1 }} activeOpacity={0.9} onPress={() => setExpanded(true)}>
                <View pointerEvents="none">
                  <Text numberOfLines={2} style={{ color: text ? theme.text : theme.textSecondary, minHeight: 24 }}>
                    {text || placeholder}
                  </Text>
                </View>
              </TouchableOpacity>
              {text.length > 0 ? (
                <TouchableOpacity onPress={handleSend} disabled={isSending} accessibilityRole="button" accessibilityLabel="Send message" className="h-9 w-9 rounded-full bg-[#008E2A] items-center justify-center mb-1">
                  <MaterialIcons name={isSending ? 'hourglass-empty' : 'send'} size={18} color={theme.text} />
                </TouchableOpacity>
              ) : (
                <>
                  <TouchableOpacity accessibilityLabel="Take a photo" accessibilityRole="button" className="h-9 w-9 rounded-full bg-[#454952] items-center justify-center mb-1">
                    <MaterialIcons name="photo-camera" size={18} color={theme.textSecondary} />
                  </TouchableOpacity>
                  <TouchableOpacity accessibilityRole="button" className="h-9 w-9 rounded-full bg-[#454952] items-center justify-center mb-1">
                    <MaterialIcons name="mic" size={18} color={theme.textSecondary} />
                  </TouchableOpacity>
                </>
              )}
            </View>
            {!atBottom && (
              <TouchableOpacity accessibilityRole="button" onPress={() => listRef.current?.scrollToEnd({ animated: true })} className="self-center mt-2 px-3 py-1 bg-[#2A2E35] rounded-full">
                <Text className="text-xs text-[#929497]">Scroll to latest</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {/* Expanded typing modal */}
        <Modal
          visible={expanded}
          animationType="fade"
          transparent
          onShow={() => requestAnimationFrame(() => expandedInputRef.current?.focus())}
        >
            <View style={{ flex:1, backgroundColor:'rgba(0,0,0,0.45)', justifyContent:'flex-end' }}>
            <Pressable accessibilityRole="button" style={{ flex:1 }} onPress={()=> setExpanded(false)} />
            <KeyboardAvoidingView behavior={Platform.select({ ios:'padding', android: undefined })}>
              <View style={{ backgroundColor:theme.surface, paddingTop:16, paddingHorizontal:12, paddingBottom: effectiveBottomInset + 16, borderTopLeftRadius:24, borderTopRightRadius:24 }}>
                <View style={{ alignSelf:'center', width:48, height:4, backgroundColor:withAlpha(theme.text, 0.3), borderRadius:2, marginBottom:12 }} />
                <ChatSafetyWarning risk={composerRisk} />
                <View style={{ maxHeight: 220, borderRadius:16, borderWidth:1, borderColor:theme.border, backgroundColor:theme.surfaceSecondary, paddingHorizontal:12, paddingVertical:8 }}>
                  <TextInput
                    ref={expandedInputRef}
                    value={text}
                    onChangeText={handleTextChange}
                    placeholder={placeholder}
                    placeholderTextColor={theme.textSecondary}
                    multiline
                    accessibilityLabel="Message input field"
                    style={{ color:theme.text, fontSize:15, minHeight:80, textAlignVertical:'top' }}
                    returnKeyType="default"
                  />
                </View>
                <View style={{ flexDirection:'row', alignItems:'center', justifyContent:'space-between', marginTop:16 }}>
                  <View style={{ flexDirection:'row', gap:12 }}>
                    <TouchableOpacity accessibilityLabel="Take a photo" accessibilityRole="button" style={{ height:42, width:42, borderRadius:21, backgroundColor:withAlpha(theme.text, 0.1), alignItems:'center', justifyContent:'center' }}>
                      <MaterialIcons name="photo-camera" size={22} color={theme.textSecondary} />
                    </TouchableOpacity>
                    <TouchableOpacity accessibilityRole="button" style={{ height:42, width:42, borderRadius:21, backgroundColor:withAlpha(theme.text, 0.1), alignItems:'center', justifyContent:'center' }}>
                      <MaterialIcons name="mic" size={22} color={theme.textSecondary} />
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity
                    disabled={!text.trim() || isSending}
                    onPress={handleSend}
                    accessibilityRole="button"
                    accessibilityLabel="Send message"
                    style={{ backgroundColor: text.trim() ? theme.primary : theme.surfaceSecondary, paddingHorizontal:24, height:44, borderRadius:22, alignItems:'center', justifyContent:'center', flexDirection:'row', gap:6 }}>
                    <MaterialIcons name={isSending? 'hourglass-empty':'send'} size={20} color={text.trim() ? theme.text : theme.textSecondary} />
                    <Text style={{ fontWeight:'600', color: text.trim() ? theme.text : theme.textSecondary }}>{isSending? 'Sending':'Send Message'}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </KeyboardAvoidingView>
          </View>
        </Modal>
        <ReportModal
          visible={reportMessageId !== null}
          onClose={() => setReportMessageId(null)}
          contentType="message"
          contentId={reportMessageId || ''}
          contentTitle="Message"
        />
      </View>
    </KeyboardAvoidingView>
  );
};

/**
 * Animated message component with slide-in effect and read receipts
 */
const AnimatedMessage: React.FC<{ message: ChatMessage; isNewMessage: boolean }> = ({ message, isNewMessage }) => {
  const { theme } = useAppThemeContext();
  const slideAnim = useRef(new Animated.Value(isNewMessage ? 20 : 0)).current;
  const fadeAnim = useRef(new Animated.Value(isNewMessage ? 0 : 1)).current;

  useEffect(() => {
    if (isNewMessage) {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 300,
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, {
          toValue: 1,
          duration: 300,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [isNewMessage, slideAnim, fadeAnim]);

  // Render read receipt icon for sent messages
  const renderReadReceipt = () => {
    if (!message.isUser || !message.status) return null;

    let iconName: any = 'check';
    let iconColor = '#929497';

    switch (message.status) {
      case 'sending':
        iconName = 'schedule';
        iconColor = 'rgba(156, 163, 175, 0.6)';
        break;
      case 'sent':
        iconName = 'check';
        iconColor = '#929497';
        break;
      case 'delivered':
        iconName = 'done-all';
        iconColor = '#929497';
        break;
      case 'read':
        iconName = 'done-all';
        iconColor = '#008E2A';
        break;
      case 'failed':
        iconName = 'error';
        iconColor = theme.errorText;
        break;
    }

    return (
      <View className="flex-row items-center mt-0.5">
        <MaterialIcons name={iconName} size={14} color={iconColor} />
      </View>
    );
  };

  return (
    <Animated.View 
      className={cn('mb-3 px-3 max-w-[80%]', message.isUser ? 'ml-auto' : 'mr-auto')}
      style={{ 
        opacity: fadeAnim,
        transform: [{ translateY: slideAnim }]
      }}
    >
      <View className={cn('px-3 py-2 rounded-2xl', message.isUser ? 'bg-[#008E2A] rounded-br-none' : 'bg-[#2A2E35] rounded-bl-none')}>
        <Text className="text-sm" style={{ color: theme.text }}>{message.text}</Text>
      </View>
      {renderReadReceipt()}
    </Animated.View>
  );
};

/**
 * Typing indicator component with animated dots
 */
const TypingIndicator: React.FC = () => {
  const dot1Anim = useRef(new Animated.Value(0)).current;
  const dot2Anim = useRef(new Animated.Value(0)).current;
  const dot3Anim = useRef(new Animated.Value(0)).current;
  const { prefersReducedMotion } = useAccessibleAnimation();

  useEffect(() => {
    if (prefersReducedMotion) {
      [dot1Anim, dot2Anim, dot3Anim].forEach((dot) => dot.setValue(0));
      return;
    }
    const createAnimation = (anim: Animated.Value, delay: number) => 
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(anim, {
            toValue: -5,
            duration: 400,
            useNativeDriver: true,
          }),
          Animated.timing(anim, {
            toValue: 0,
            duration: 400,
            useNativeDriver: true,
          }),
        ])
      );

    const anim1 = createAnimation(dot1Anim, 0);
    const anim2 = createAnimation(dot2Anim, 150);
    const anim3 = createAnimation(dot3Anim, 300);

    anim1.start();
    anim2.start();
    anim3.start();

    return () => {
      anim1.stop();
      anim2.stop();
      anim3.stop();
    };
  }, [dot1Anim, dot2Anim, dot3Anim, prefersReducedMotion]);

  return (
    <View className="mb-3 px-3 max-w-[80%] mr-auto">
      <View className="px-4 py-3 rounded-2xl bg-[#2A2E35] rounded-bl-none flex-row gap-1.5">
        <Animated.View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: '#929497',
            transform: [{ translateY: dot1Anim }]
          }}
        />
        <Animated.View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: '#929497',
            transform: [{ translateY: dot2Anim }]
          }}
        />
        <Animated.View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: '#929497',
            transform: [{ translateY: dot3Anim }]
          }}
        />
      </View>
    </View>
  );
};
