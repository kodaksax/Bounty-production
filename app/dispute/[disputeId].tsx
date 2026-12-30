import { sanitizeErrorMessage } from '../../lib/utils/error-messages'
import { MaterialIcons } from '@expo/vector-icons'
import { useLocalSearchParams, useRouter } from 'expo-router'
import React, { useCallback, useEffect, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useAttachmentUpload } from '../../hooks/use-attachment-upload'
import { disputeService } from '../../lib/services/dispute-service'
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from '../../lib/services/private-media'
import { userProfileService } from '../../lib/services/userProfile'
import type { BountyDispute } from '../../lib/types'
import { getCurrentUserId } from '../../lib/utils/data-utils'
import { getDisputeStatusColor, getDisputeStatusIcon } from '../../lib/utils/dispute-helpers'
import { EvidenceContent, type EvidenceView } from '../../components/disputes/evidence-content'
import { KeyboardAvoidingScreen } from '../../components/ui/keyboard-avoiding'
import { withReplayMask } from '../../components/replay-mask';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { withAlpha } from '../../lib/utils';
import { showToast } from '../../lib/toast';
import { useSingleFlightCallback } from 'hooks/useSingleFlight'
import type { AppError } from '../../lib/utils/app-error'
import { normalizeReadError } from '../../lib/utils/read-error'
import { ErrorState } from '../../components/ui/error-state'
import { ScreenLoader } from '../../components/ui/screen-loader'

type CommentItem = {
  id: string
  userId: string
  username?: string
  comment: string
  isInternal: boolean
  createdAt: string
}

type EvidenceItem = {
  id: string
  uploadedBy: string
  uploaderName?: string
  type: string
  content: string
  description?: string
  mimeType?: string
  createdAt: string
}

function DisputeDetailScreen() {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const { disputeId } = useLocalSearchParams<{ disputeId: string }>()
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const currentUserId = getCurrentUserId()

  const [dispute, setDispute] = useState<BountyDispute | null>(null)
  const [comments, setComments] = useState<CommentItem[]>([])
  const [evidence, setEvidence] = useState<EvidenceItem[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<AppError | null>(null)
  const [newComment, setNewComment] = useState('')
  const [isSendingComment, setIsSendingComment] = useState(false)
  const [activeTab, setActiveTab] = useState<'comments' | 'evidence'>('comments')
  const [textEvidence, setTextEvidence] = useState('')

  const { pickAttachment } = useAttachmentUpload({
    bucket: PRIVATE_MEDIA_BUCKET,
    folder: privateMediaFolder('disputes', dispute?.bountyId, currentUserId),
    maxSizeMB: 10,
    allowsMultiple: false,
    onUploaded: async (attachment) => {
      if (!disputeId || !currentUserId) return
      const success = await disputeService.uploadEvidence(disputeId, currentUserId, {
        type: attachment.mimeType?.startsWith('image/') ? 'image' : 'document',
        content: attachment.remoteUri || attachment.uri,
        description: attachment.name,
        mimeType: attachment.mimeType,
        fileSize: attachment.size,
      })
      if (success) {
        loadEvidence()
        showToast({ message: 'Your evidence has been uploaded.' })
      } else {
        // The file itself uploaded fine (onUploaded only fires on storage
        // success) but persisting its metadata into dispute_evidence failed
        // — without this branch that failure was completely silent: no
        // alert, no retry, and the file was orphaned in storage with
        // nothing linking it to the dispute.
        Alert.alert(
          "Couldn't save evidence",
          'Your file uploaded, but we could not attach it to this dispute. Please try again.'
        )
      }
    },
    onError: (error) => {
      Alert.alert("Couldn't upload that file", sanitizeErrorMessage(error))
    },
  })

  const loadDispute = useCallback(async () => {
    if (!disputeId) return
    try {
      const d = await disputeService.getDisputeById(disputeId, { throwOnError: true })
      setDispute(d)
      setLoadError(null)
    } catch (err) {
      console.error('Error loading dispute:', err)
      setLoadError(normalizeReadError(err, { operation: 'dispute.load', workflow: 'dispute' }))
    }
  }, [disputeId])

  const loadComments = useCallback(async () => {
    if (!disputeId) return
    try {
      const rawComments = await disputeService.getDisputeComments(disputeId)
      // Enrich with usernames
      const enriched: CommentItem[] = await Promise.all(
        (rawComments || []).map(async (c: any) => {
          let username = 'User'
          try {
            const profile = await userProfileService.getProfile(c.user_id)
            username = profile?.username || 'User'
          } catch { }
          return {
            id: c.id,
            userId: c.user_id,
            username,
            comment: c.comment,
            isInternal: c.is_internal,
            createdAt: c.created_at,
          }
        })
      )
      setComments(enriched)
    } catch (err) {
      console.error('Error loading comments:', err)
    }
  }, [disputeId])

  const loadEvidence = useCallback(async () => {
    if (!disputeId) return
    try {
      const rawEvidence = await disputeService.getDisputeEvidence(disputeId)
      const enriched: EvidenceItem[] = await Promise.all(
        (rawEvidence || []).map(async (e: any) => {
          let uploaderName = 'User'
          try {
            const profile = await userProfileService.getProfile(e.uploaded_by)
            uploaderName = profile?.username || 'User'
          } catch { }
          return {
            id: e.id,
            uploadedBy: e.uploaded_by,
            uploaderName,
            type: e.type,
            content: e.content,
            description: e.description,
            mimeType: e.mime_type,
            createdAt: e.created_at,
          }
        })
      )
      setEvidence(enriched)
    } catch (err) {
      console.error('Error loading evidence:', err)
    }
  }, [disputeId])

  const loadAll = useCallback(async () => {
    setIsLoading(true)
    await Promise.all([loadDispute(), loadComments(), loadEvidence()])
    setIsLoading(false)
  }, [loadDispute, loadComments, loadEvidence])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // Single-flight: a double tap on Send posts the comment once.
  const handleSendComment = useSingleFlightCallback(async () => {
    if (!newComment.trim() || !disputeId || !currentUserId) return
    try {
      setIsSendingComment(true)
      const success = await disputeService.addComment(
        disputeId,
        currentUserId,
        newComment.trim(),
        false
      )
      if (success) {
        setNewComment('')
        await loadComments()
      } else {
        Alert.alert("Couldn't send comment", "Please try again.")
      }
    } catch (err) {
      Alert.alert("Couldn't send comment", "Please try again.")
    } finally {
      setIsSendingComment(false)
    }
  })

  const handleAddTextEvidence = async () => {
    if (!textEvidence.trim() || !disputeId || !currentUserId) return
    try {
      const success = await disputeService.uploadEvidence(disputeId, currentUserId, {
        type: 'text',
        content: textEvidence.trim(),
        description: 'Written statement',
      })
      if (success) {
        setTextEvidence('')
        await loadEvidence()
        showToast({ message: 'Your written statement has been submitted.' })
      }
    } catch (err) {
      Alert.alert("Couldn't add evidence", "Please try again.")
    }
  }

  const handleEscalate = async () => {
    if (!disputeId) return
    Alert.alert(
      'Request Escalation',
      'This will flag the dispute for priority admin review. Continue?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Escalate',
          onPress: async () => {
            try {
              await disputeService.requestEscalation(disputeId)
              await loadDispute()
              Alert.alert('Escalated', 'Your dispute has been flagged for priority review.')
            } catch (err) {
              Alert.alert("Couldn't escalate", "Please try again.")
            }
          },
        },
      ]
    )
  }

  const relativeTime = (iso: string) => {
    try {
      const delta = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
      if (delta < 60) return 'just now'
      if (delta < 3600) return `${Math.floor(delta / 60)}m ago`
      if (delta < 86400) return `${Math.floor(delta / 3600)}h ago`
      return `${Math.floor(delta / 86400)}d ago`
    } catch {
      return ''
    }
  }

  // Check if dispute has been open long enough to escalate (3+ days)
  const canEscalate = dispute && !dispute.escalated &&
    dispute.status === 'open' &&
    (Date.now() - new Date(dispute.createdAt).getTime()) > 3 * 24 * 60 * 60 * 1000

  if (isLoading) {
    return <ScreenLoader label="Loading dispute…" />
  }

  // A failed read is not a missing dispute: say so, and offer to try again.
  if (!dispute && loadError) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        <View style={styles.errorContainer}>
          <ErrorState
            error={loadError}
            title="We couldn't load this dispute"
            onRetry={() => void loadAll()}
            secondaryActionLabel="Go back"
            onSecondaryAction={() => router.back()}
          />
        </View>
      </View>
    )
  }

  if (!dispute) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        <View style={styles.errorContainer}>
          <MaterialIcons name="error-outline" size={48} color={theme.errorText} />
          <Text style={styles.errorText}>Dispute not found</Text>
          <TouchableOpacity accessibilityRole="button" style={styles.backBtn} onPress={() => router.back()}>
            <Text style={styles.backBtnText}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    )
  }

  const isResolved = dispute.status === 'resolved' || dispute.status === 'closed'
  const statusColor = getDisputeStatusColor(dispute.status, theme)
  const statusIcon = getDisputeStatusIcon(dispute.status)
  const stageLabel = dispute.disputeStage === 'in_progress' ? 'Work In Progress' :
    dispute.disputeStage === 'review_verify' ? 'Review & Verify' : 'Cancellation'
  const isParticipant = currentUserId === dispute.initiatorId || currentUserId === dispute.respondentId

  return (
    // The comment/evidence composer is pinned to the bottom, so the whole
    // screen gives up the keyboard's height and the list above shrinks with
    // it. `offset` is the bar's own safe-area padding — the keyboard already
    // covers that area, and counting it twice leaves a gap under the input.
    <KeyboardAvoidingScreen
      style={[styles.container, { paddingTop: insets.top }]}
      offset={insets.bottom}
    >
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity accessibilityLabel="Go back" accessibilityRole="button" onPress={() => router.back()} style={{ padding: 4 }}>
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Dispute details</Text>
        <View style={[styles.statusBadge, { backgroundColor: statusColor + '20' }]}>
          <MaterialIcons name={statusIcon as any} size={14} color={statusColor} />
          <Text style={[styles.statusText, { color: statusColor }]}>{dispute.status.replace('_', ' ')}</Text>
        </View>
      </View>

      {/* Dispute info */}
      <View style={styles.disputeInfo}>
        <View style={styles.stageTag}>
          <MaterialIcons name="label" size={14} color={theme.warningText} />
          <Text style={styles.stageTagText}>Stage: {stageLabel}</Text>
        </View>
        <Text style={styles.reasonLabel}>Reason</Text>
        <Text style={styles.reasonText}>{dispute.reason}</Text>
        <Text style={styles.timeText}>Opened {relativeTime(dispute.createdAt)}</Text>
      </View>

      {/* Resolution banner */}
      {isResolved && dispute.resolution && (
        <View style={styles.resolutionBanner}>
          <MaterialIcons name="check-circle" size={20} color={theme.primaryLight} />
          <View style={{ flex: 1 }}>
            <Text style={styles.resolutionTitle}>Resolution</Text>
            <Text style={styles.resolutionText}>{dispute.resolution}</Text>
            {dispute.winner && (
              <Text style={styles.resolutionWinner}>
                Decided in favor of: {dispute.winner}
              </Text>
            )}
          </View>
        </View>
      )}

      {/* Escalation option */}
      {canEscalate && isParticipant && (
        <TouchableOpacity accessibilityRole="button" style={styles.escalateBtn} onPress={handleEscalate}>
          <MaterialIcons name="priority-high" size={18} color={theme.warningText} />
          <Text style={styles.escalateBtnText}>Request escalation</Text>
        </TouchableOpacity>
      )}

      {/* Tabs */}
      <View style={styles.tabBar}>
        <TouchableOpacity accessibilityRole="button"
          style={[styles.tab, activeTab === 'comments' && styles.tabActive]}
          onPress={() => setActiveTab('comments')}
        >
          <MaterialIcons name="chat" size={18} color={theme.primaryLight} />
          <Text style={[styles.tabText, activeTab === 'comments' && styles.tabTextActive]}>
            Messages ({comments.length})
          </Text>
        </TouchableOpacity>
        <TouchableOpacity accessibilityRole="button"
          style={[styles.tab, activeTab === 'evidence' && styles.tabActive]}
          onPress={() => setActiveTab('evidence')}
        >
          <MaterialIcons name="folder" size={18} color={theme.primaryLight} />
          <Text style={[styles.tabText, activeTab === 'evidence' && styles.tabTextActive]}>
            Evidence ({evidence.length})
          </Text>
        </TouchableOpacity>
      </View>

      {/* Content */}
      {activeTab === 'comments' ? (
        <>
          <FlatList
            data={comments}
            keyExtractor={(item) => item.id}
            style={styles.list}
            contentContainerStyle={{ paddingBottom: 16, paddingHorizontal: 16 }}
            ListEmptyComponent={
              <View style={styles.emptyState}>
                <MaterialIcons name="chat-bubble-outline" size={40} color={withAlpha(theme.primary, 0.3)} />
                <Text style={styles.emptyText}>No messages yet. Start the conversation.</Text>
              </View>
            }
            renderItem={({ item }) => {
              const isMe = item.userId === currentUserId
              return (
                <View style={[styles.commentBubble, isMe && styles.commentBubbleMine]}>
                  <View style={styles.commentHeader}>
                    <Text style={styles.commentUsername}>
                      {isMe ? 'You' : item.username}
                    </Text>
                    <Text style={styles.commentTime}>{relativeTime(item.createdAt)}</Text>
                  </View>
                  <Text style={styles.commentText}>{item.comment}</Text>
                </View>
              )
            }}
          />
          {/* Comment input */}
          {!isResolved && isParticipant && (
            <View style={[styles.commentInputBar, { paddingBottom: insets.bottom + 8 }]}>
              <TextInput
                style={styles.commentInput}
                placeholder="Type a message..."
                placeholderTextColor={withAlpha(theme.text, 0.4)}
                value={newComment}
                onChangeText={setNewComment}
                multiline
                maxLength={2000}
              />
              <TouchableOpacity accessibilityRole="button"
                style={[styles.sendBtn, (!newComment.trim() || isSendingComment) && styles.sendBtnDisabled]}
                onPress={handleSendComment}
                disabled={!newComment.trim() || isSendingComment}
              >
                {isSendingComment ? (
                  <ActivityIndicator size="small" color={theme.onPrimary} />
                ) : (
                  <MaterialIcons name="send" size={20} color={theme.onPrimary} />
                )}
              </TouchableOpacity>
            </View>
          )}
        </>
      ) : (
        <>
          <FlatList
            data={evidence}
            keyExtractor={(item) => item.id}
            style={styles.list}
            contentContainerStyle={{ paddingBottom: 16, paddingHorizontal: 16 }}
            ListEmptyComponent={
              <View style={styles.emptyState}>
                <MaterialIcons name="folder-open" size={40} color={withAlpha(theme.primary, 0.3)} />
                <Text style={styles.emptyText}>No evidence submitted yet.</Text>
              </View>
            }
            ListFooterComponent={
              !isResolved && isParticipant ? (
                <View style={styles.addEvidenceSection}>
                  <Text style={styles.addEvidenceTitle}>Add evidence</Text>
                  <View style={styles.evidenceInputRow}>
                    <TextInput
                      style={[styles.commentInput, { flex: 1 }]}
                      placeholder="Written statement..."
                      placeholderTextColor={withAlpha(theme.text, 0.4)}
                      value={textEvidence}
                      onChangeText={setTextEvidence}
                    />
                    <TouchableOpacity accessibilityLabel="Add" accessibilityRole="button"
                      style={[styles.sendBtn, !textEvidence.trim() && styles.sendBtnDisabled]}
                      onPress={handleAddTextEvidence}
                      disabled={!textEvidence.trim()}
                    >
                      <MaterialIcons name="add" size={20} color={theme.onPrimary} />
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity accessibilityRole="button" style={styles.uploadBtn} onPress={() => pickAttachment()}>
                    <MaterialIcons name="attach-file" size={18} color={theme.primaryLight} />
                    <Text style={styles.uploadBtnText}>Upload file</Text>
                  </TouchableOpacity>
                </View>
              ) : null
            }
            renderItem={({ item }) => (
              <View style={styles.evidenceCard}>
                <View style={styles.evidenceHeader}>
                  <MaterialIcons
                    name={
                      item.type === 'text' ? 'text-snippet' :
                      item.type === 'link' ? 'link' :
                      item.type === 'image' ? 'image' : 'insert-drive-file'
                    }
                    size={20}
                    color={theme.primaryLight}
                  />
                  <Text style={styles.evidenceUploader}>{item.uploaderName}</Text>
                  <Text style={styles.evidenceTime}>{relativeTime(item.createdAt)}</Text>
                </View>
                <EvidenceContent item={item as EvidenceView} />
              </View>
            )}
          />
        </>
      )}
    </KeyboardAvoidingScreen>
  )
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
  },
  errorText: {
    color: theme.errorText,
    fontSize: 16,
  },
  backBtn: {
    backgroundColor: theme.primary,
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 8,
  },
  backBtnText: {
    color: theme.onPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: withAlpha(theme.primary, 0.1),
  },
  headerTitle: {
    flex: 1,
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  statusText: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  disputeInfo: {
    padding: 16,
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: withAlpha(theme.primary, 0.1),
  },
  stageTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    backgroundColor: withAlpha(theme.warning, 0.15),
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  stageTagText: {
    color: theme.warningText,
    fontSize: 12,
    fontWeight: '600',
  },
  reasonLabel: {
    color: theme.primaryLight,
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  reasonText: {
    color: theme.text,
    fontSize: 14,
    lineHeight: 20,
  },
  timeText: {
    color: withAlpha(theme.text, 0.5),
    fontSize: 12,
  },
  resolutionBanner: {
    flexDirection: 'row',
    gap: 12,
    backgroundColor: withAlpha(theme.text, 0.05),
    margin: 16,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: withAlpha(theme.text, 0.1),
  },
  resolutionTitle: {
    color: theme.primaryLight,
    fontSize: 13,
    fontWeight: '700',
  },
  resolutionText: {
    color: withAlpha(theme.text, 0.8),
    fontSize: 13,
    lineHeight: 18,
    marginTop: 4,
  },
  resolutionWinner: {
    color: theme.primaryLight,
    fontSize: 12,
    fontWeight: '600',
    marginTop: 6,
  },
  escalateBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 10,
    backgroundColor: withAlpha(theme.warning, 0.15),
    borderRadius: 12,
    borderWidth: 1,
    borderColor: withAlpha(theme.warning, 0.3),
  },
  escalateBtnText: {
    color: theme.warningText,
    fontSize: 13,
    fontWeight: '600',
  },
  tabBar: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: withAlpha(theme.primary, 0.1),
  },
  tab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
  },
  tabActive: {
    borderBottomWidth: 2,
    borderBottomColor: theme.primary,
  },
  tabText: {
    color: theme.primaryLight,
    fontSize: 13,
    fontWeight: '500',
  },
  tabTextActive: {
    color: theme.primaryLight,
    fontWeight: '700',
  },
  list: {
    flex: 1,
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 48,
    gap: 12,
  },
  emptyText: {
    color: withAlpha(theme.text, 0.5),
    fontSize: 14,
  },
  commentBubble: {
    backgroundColor: withAlpha(theme.primary, 0.15),
    borderRadius: 12,
    padding: 12,
    marginTop: 8,
    borderWidth: 1,
    borderColor: withAlpha(theme.primary, 0.1),
  },
  commentBubbleMine: {
    backgroundColor: theme.surfaceSecondary,
    borderColor: withAlpha(theme.text, 0.1),
  },
  commentHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  commentUsername: {
    color: theme.primaryLight,
    fontSize: 12,
    fontWeight: '600',
  },
  commentTime: {
    color: withAlpha(theme.text, 0.4),
    fontSize: 12,
  },
  commentText: {
    color: theme.text,
    fontSize: 14,
    lineHeight: 20,
  },
  commentInputBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: withAlpha(theme.primary, 0.1),
    backgroundColor: theme.background,
  },
  commentInput: {
    flex: 1,
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    padding: 10,
    color: theme.text,
    fontSize: 14,
    maxHeight: 100,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  sendBtn: {
    backgroundColor: theme.primary,
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sendBtnDisabled: {
    backgroundColor: withAlpha(theme.text, 0.1),
  },
  addEvidenceSection: {
    gap: 10,
    marginTop: 16,
    paddingTop: 16,
    borderTopWidth: 1,
    borderTopColor: withAlpha(theme.primary, 0.1),
  },
  addEvidenceTitle: {
    color: theme.primaryLight,
    fontSize: 13,
    fontWeight: '600',
  },
  evidenceInputRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  uploadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: 10,
    backgroundColor: withAlpha(theme.primary, 0.2),
    borderRadius: 8,
    borderWidth: 1,
    borderColor: withAlpha(theme.primary, 0.2),
    borderStyle: 'dashed',
  },
  uploadBtnText: {
    color: theme.primaryLight,
    fontSize: 13,
  },
  evidenceCard: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 12,
    marginTop: 8,
    gap: 6,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  evidenceHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  evidenceUploader: {
    flex: 1,
    color: theme.primaryLight,
    fontSize: 12,
    fontWeight: '600',
  },
  evidenceTime: {
    color: withAlpha(theme.text, 0.4),
    fontSize: 12,
  },
})
}

export default withReplayMask(DisputeDetailScreen);
