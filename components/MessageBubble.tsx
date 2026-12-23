import { MaterialIcons } from '@expo/vector-icons';
import React, { memo, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { cn } from '../lib/utils';
import { getMediaKind, isEmojiOnly, mediaFileName, mediaPreviewLabel } from '../lib/utils/message-media';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { withAlpha } from '../lib/utils';
import { MediaImage } from './ui/media-image';

/**
 * Every text size in a message bubble, in one place. Change these to resize
 * chat text; the styles below and the message body read from here.
 */
export const MESSAGE_FONT_SIZE = {
  /** The message text itself */
  body: 18,
  /** Emoji-only messages, drawn large with no bubble */
  emojiOnly: 44,
  /** "Replying to" sender name inside a reply quote */
  quoteSender: 14,
  /** Quoted text inside a reply quote */
  quoteText: 14,
  /** "Pinned" badge */
  pinnedBadge: 14,
  /** File name on a non-previewable attachment chip */
  fileName: 14,
  /** "Retry" under a failed message */
  retry: 14,
} as const;

/** The message a reply quotes, resolved by the screen from the thread. */
export interface QuotedMessage {
  id: string;
  /** "You" or the sender's display name. */
  senderLabel: string;
  text: string;
  mediaUrl?: string | null;
}

export interface MessageBubbleProps {
  id: string;
  text: string;
  isUser: boolean;
  /** Public URL of an attached image / video / document, when the message has one */
  mediaUrl?: string | null;
  status?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  isPinned?: boolean;
  /**
   * The message this one replies to, when its original is still available in
   * the loaded thread.
   */
  replyTo?: QuotedMessage;
  /** Briefly emphasised after the viewer jumps here from a reply's quote. */
  isHighlighted?: boolean;
  onLongPress?: (messageId: string) => void;
  /** Called with the quoted message's id when the quote block is tapped */
  onReplyPress?: (messageId: string) => void;
  onRetry?: (messageId: string) => void;
  /** Called with the media URL when the attachment is tapped (opens the viewer) */
  onMediaPress?: (mediaUrl: string) => void;
}

/**
 * Individual message bubble with attachment rendering, status indicators and
 * long-press support.
 */
export const MessageBubble = memo(({ 
  id,
  text, 
  isUser, 
  mediaUrl,
  status,
  isPinned,
  replyTo,
  isHighlighted,
  onLongPress,
  onRetry,
  onMediaPress,
  onReplyPress
}: MessageBubbleProps) => {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [mediaFailed, setMediaFailed] = useState(false);

  const handleLongPress = () => {
    if (onLongPress) {
      onLongPress(id);
    }
  };

  const handleRetry = () => {
    if (onRetry) {
      onRetry(id);
    }
  };

  const handleMediaPress = () => {
    if (mediaUrl && onMediaPress) {
      onMediaPress(mediaUrl);
    }
  };

  const mediaKind = useMemo(() => (mediaUrl ? getMediaKind(mediaUrl) : null), [mediaUrl]);
  const hasText = text.trim().length > 0;
  // Emoji-only messages render large and without a bubble, the way every other
  // chat app does it.
  const jumboEmoji = hasText && !mediaUrl && isEmojiOnly(text);

  const renderStatusIcon = () => {
    if (!isUser || !status) return null;

    switch (status) {
      case 'sending':
        return (
          <View style={styles.statusContainer}>
            <MaterialIcons name="schedule" size={12} color="rgba(156, 163, 175, 0.6)" />
          </View>
        );
      case 'sent':
        return (
          <View style={styles.statusContainer}>
            <MaterialIcons name="check" size={12} color={theme.textSecondary} />
          </View>
        );
      case 'delivered':
        return (
          <View style={styles.statusContainer}>
            <MaterialIcons name="done-all" size={12} color={theme.textSecondary} />
          </View>
        );
      case 'read':
        return (
          <View style={styles.statusContainer}>
            <MaterialIcons name="done-all" size={12} color={theme.infoText} />
          </View>
        );
      case 'failed':
        return (
          <View style={styles.statusContainer}>
            <MaterialIcons name="error" size={12} color={theme.errorText} />
          </View>
        );
      default:
        return null;
    }
  };

  // Quote of the message being replied to. The accent bar on its left edge is
  // the visual "points at" cue; tapping it jumps the thread to the original.
  const renderQuote = () => {
    if (!replyTo) return null;

    const preview = replyTo.text.trim() || mediaPreviewLabel(replyTo.mediaUrl);

    return (
      <TouchableOpacity
        style={[styles.quote, isUser ? styles.quoteUser : styles.quoteOther]}
        onPress={() => onReplyPress?.(replyTo.id)}
        onLongPress={handleLongPress}
        disabled={!onReplyPress}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Replying to ${replyTo.senderLabel}: ${preview}`}
        accessibilityHint="Jumps to the original message"
      >
        <View style={[styles.quoteBar, isUser ? styles.quoteBarUser : styles.quoteBarOther]} />
        <View style={styles.quoteBody}>
          <View style={styles.quoteHeader}>
            <MaterialIcons name="reply" size={12} color={isUser ? '#DBF0E1' : theme.primaryLight} />
            <Text
              style={[styles.quoteSender, isUser ? styles.quoteSenderUser : styles.quoteSenderOther]}
              numberOfLines={1}
            >
              {replyTo.senderLabel}
            </Text>
          </View>
          <Text
            style={[styles.quoteText, !isUser && styles.quoteTextOther]}
            numberOfLines={2}
          >
            {preview}
          </Text>
        </View>
      </TouchableOpacity>
    );
  };

  const renderMedia = () => {
    if (!mediaUrl) return null;

    // Broken/expired URL, or a document the platform can't thumbnail: show a
    // tappable file chip rather than a blank space.
    if (mediaFailed || mediaKind === 'file') {
      return (
        <TouchableOpacity
          style={styles.fileChip}
          onPress={handleMediaPress}
          onLongPress={handleLongPress}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`Open attachment ${mediaFileName(mediaUrl)}`}
        >
          <MaterialIcons
            name={mediaFailed ? 'broken-image' : 'insert-drive-file'}
            size={20}
            color={isUser ? theme.onPrimary : otherInk(theme)}
          />
          <Text style={[styles.fileChipText, !isUser && styles.inkOther]} numberOfLines={1}>
            {mediaFileName(mediaUrl)}
          </Text>
        </TouchableOpacity>
      );
    }

    return (
      <TouchableOpacity
        onPress={handleMediaPress}
        onLongPress={handleLongPress}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel={mediaKind === 'video' ? 'Open video attachment' : 'Open image attachment'}
      >
        <View style={[styles.mediaWrapper, hasText && styles.mediaWrapperWithText]}>
          <MediaImage
            uri={mediaUrl}
            style={styles.media}
            contentFit="cover"
            transition={120}
            onError={() => setMediaFailed(true)}
            accessibilityIgnoresInvertColors
          />
          {status === 'sending' && (
            <View style={styles.mediaOverlay}>
              <ActivityIndicator size="small" color={theme.onPrimary} />
            </View>
          )}
          {mediaKind === 'video' && status !== 'sending' && (
            <View style={styles.playOverlay}>
              <MaterialIcons name="play-arrow" size={28} color={theme.onPrimary} />
            </View>
          )}
        </View>
      </TouchableOpacity>
    );
  };

  // An emoji-only reply still needs its quote, so it keeps the bubble layout.
  if (jumboEmoji && replyTo === undefined) {
    return (
      <TouchableOpacity accessibilityRole="button" activeOpacity={0.8} onLongPress={handleLongPress} delayLongPress={500}>
        <View
          className={cn('mb-3 px-3 max-w-[80%]', isUser ? 'ml-auto' : 'mr-auto')}
          style={isHighlighted ? styles.highlighted : undefined}
        >
          {isPinned && (
            <View style={styles.pinnedBadge}>
              <MaterialIcons name="push-pin" size={12} color={theme.warningText} />
              <Text style={styles.pinnedText}>Pinned</Text>
            </View>
          )}
          <Text style={[styles.jumboEmoji, isUser ? styles.jumboEmojiUser : null]}>
            {text.trim()}
          </Text>
          {renderStatusIcon()}
        </View>
      </TouchableOpacity>
    );
  }

  return (
    <TouchableOpacity accessibilityRole="button"
      activeOpacity={0.8}
      onLongPress={handleLongPress}
      delayLongPress={500}
    >
      <View
        className={cn('mb-3 px-3 max-w-[80%]', isUser ? 'ml-auto' : 'mr-auto')}
        style={isHighlighted ? styles.highlighted : undefined}
      >
        <View
          className={cn('px-3 py-2 rounded-2xl', isUser ? 'rounded-br-none' : 'rounded-bl-none')}
          style={isUser ? styles.bubbleUser : styles.bubbleOther}
          testID={isUser ? 'message-bubble-user' : 'message-bubble-other'}
        >
          {isPinned && (
            <View style={styles.pinnedBadge}>
              <MaterialIcons name="push-pin" size={12} color={theme.warningText} />
              <Text style={styles.pinnedText}>Pinned</Text>
            </View>
          )}
          {renderQuote()}
          {renderMedia()}
          {/* Attachment-only messages carry empty text — don't render an empty
              Text node, which would add a stray blank line under the image. */}
          {hasText && <Text style={[styles.body, !isUser && styles.inkOther]}>{text}</Text>}
          {renderStatusIcon()}
        </View>
        {/* Retry button for failed messages */}
        {status === 'failed' && isUser && onRetry && (
          <TouchableOpacity accessibilityRole="button" 
            onPress={handleRetry}
            style={styles.retryButton}
            activeOpacity={0.7}
          >
            <MaterialIcons name="refresh" size={16} color={theme.errorText} />
            <Text style={styles.retryText}>Try again</Text>
          </TouchableOpacity>
        )}
      </View>
    </TouchableOpacity>
  );
});

MessageBubble.displayName = 'MessageBubble';

/**
 * Text on the other person's bubble. In light mode that bubble is a white card
 * on the cream page, like every other surface (#1208); in dark mode it stays
 * the raised graphite it always was, with white text.
 */
function otherInk(theme: AppTheme): string {
  return theme.isDark ? theme.onPrimary : theme.text;
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  bubbleUser: {
    backgroundColor: theme.primary,
  },
  bubbleOther: theme.isDark
    ? { backgroundColor: theme.surfaceRaised }
    : {
        backgroundColor: theme.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.borderSubtle,
      },
  inkOther: {
    color: otherInk(theme),
  },
  body: {
    fontSize: MESSAGE_FONT_SIZE.body,
    lineHeight: Math.round(MESSAGE_FONT_SIZE.body * 1.45),
    color: theme.onPrimary,
  },
  highlighted: {
    borderRadius: 16,
    backgroundColor: withAlpha(theme.primary, 0.18),
  },
  quote: {
    flexDirection: 'row',
    borderRadius: 12,
    overflow: 'hidden',
    marginBottom: 6,
    maxWidth: 240,
  },
  quoteUser: {
    backgroundColor: 'rgba(0, 0, 0, 0.18)',
  },
  quoteOther: {
    backgroundColor: withAlpha(theme.text, 0.08),
  },
  quoteBar: {
    width: 3,
    alignSelf: 'stretch',
  },
  quoteBarUser: {
    backgroundColor: theme.primaryTint,
  },
  quoteBarOther: {
    backgroundColor: theme.primary,
  },
  quoteBody: {
    flexShrink: 1,
    paddingVertical: 6,
    paddingHorizontal: 8,
    gap: 2,
  },
  quoteHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  quoteSender: {
    fontSize: MESSAGE_FONT_SIZE.quoteSender,
    fontWeight: '700',
  },
  quoteSenderUser: {
    color: '#DBF0E1',
  },
  quoteSenderOther: {
    color: theme.primaryLight,
  },
  quoteText: {
    fontSize: MESSAGE_FONT_SIZE.quoteText,
    color: withAlpha(theme.onPrimary, 0.85),
  },
  quoteTextOther: {
    color: withAlpha(otherInk(theme), 0.85),
  },
  quoteTextUnavailable: {
    fontStyle: 'italic',
    color: withAlpha(theme.onPrimary, 0.6),
  },
  statusContainer: {
    alignSelf: 'flex-end',
    marginTop: 4,
  },
  pinnedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginBottom: 4,
    paddingVertical: 2,
    paddingHorizontal: 6,
    backgroundColor: withAlpha(theme.warning, 0.2),
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  pinnedText: {
    fontSize: MESSAGE_FONT_SIZE.pinnedBadge,
    color: theme.warningText,
    fontWeight: '600',
  },
  mediaWrapper: {
    width: 220,
    height: 220,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: 'rgba(0, 0, 0, 0.2)',
  },
  mediaWrapperWithText: {
    marginBottom: 6,
  },
  media: {
    width: '100%',
    height: '100%',
  },
  mediaOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
  },
  playOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: withAlpha(theme.text, 0.12),
    maxWidth: 220,
    marginBottom: 2,
  },
  fileChipText: {
    flexShrink: 1,
    fontSize: MESSAGE_FONT_SIZE.fileName,
    color: theme.onPrimary,
  },
  jumboEmoji: {
    fontSize: MESSAGE_FONT_SIZE.emojiOnly,
    lineHeight: Math.round(MESSAGE_FONT_SIZE.emojiOnly * 1.23),
  },
  jumboEmojiUser: {
    textAlign: 'right',
  },
  retryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 8,
    marginTop: 4,
    backgroundColor: withAlpha(theme.error, 0.1),
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.error,
    alignSelf: 'flex-end',
  },
  retryText: {
    fontSize: MESSAGE_FONT_SIZE.retry,
    color: theme.errorText,
    fontWeight: '600',
  },
});
}
