import { sanitizeErrorMessage } from '../lib/utils/error-messages'
import { MaterialIcons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useAttachmentUpload } from '../hooks/use-attachment-upload'
import { KeyboardAvoidingScreen, KeyboardAwareScrollView } from './ui/keyboard-avoiding'
import { DisputeAlreadyActiveError, disputeService } from '../lib/services/dispute-service'
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from '../lib/services/private-media'
import { useAppThemeContext } from '../lib/themes/AppThemeContext'
import type { AppTheme } from '../lib/themes/types'
import type { LocalDisputeEvidence } from '../lib/types'
import { withAlpha } from '../lib/utils';
import { showToast } from '../lib/toast'
import { useSingleFlight } from '../hooks/useSingleFlight'

/** Pinned footer (12pt padding + 48pt button + 12pt padding) plus breathing room. */
const FOOTER_CLEARANCE = 88

type Props = {
  visible: boolean
  bountyId: string
  bountyTitle: string
  initiatorId: string
  respondentId: string
  stage: 'in_progress' | 'review_verify'
  onClose: () => void
  onDisputeCreated: (disputeId: string) => void
}

type Step = 'info' | 'reason' | 'evidence' | 'confirm'

const STEPS: Step[] = ['info', 'reason', 'evidence', 'confirm']

const DISPUTE_REASONS = [
  'Work quality does not meet requirements',
  'Unresponsive or abandoned work',
  'Scope disagreement',
  'Missed deadline or timeline',
  'Communication breakdown',
  'Other (describe below)',
]

export function WorkflowDisputeModal({
  visible,
  bountyId,
  bountyTitle,
  initiatorId,
  respondentId,
  stage,
  onClose,
  onDisputeCreated,
}: Props) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const { theme } = useAppThemeContext()
  const styles = useMemo(() => makeStyles(theme), [theme]);

  const [currentStep, setCurrentStep] = useState<Step>('info')
  const [selectedReason, setSelectedReason] = useState<string | null>(null)
  const [reasonText, setReasonText] = useState('')
  const [evidenceItems, setEvidenceItems] = useState<LocalDisputeEvidence[]>([])
  const [textEvidence, setTextEvidence] = useState('')
  const [linkEvidence, setLinkEvidence] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Two confirmations (from a double tap on Submit) must create one dispute.
  const submitFlight = useSingleFlight()

  const { pickAttachment, isUploading } = useAttachmentUpload({
    bucket: PRIVATE_MEDIA_BUCKET,
    folder: privateMediaFolder('disputes', bountyId, initiatorId),
    maxSizeMB: 10,
    allowsMultiple: true,
    // An on-device cache key is not evidence anyone else can open.
    requireRemote: true,
    onUploaded: (attachment) => {
      const evidence: LocalDisputeEvidence = {
        id: attachment.id,
        type: attachment.mimeType?.startsWith('image/') ? 'image' : 'document',
        content: attachment.remoteUri || attachment.uri,
        description: attachment.name,
        mimeType: attachment.mimeType,
        fileSize: attachment.size,
        uploadedAt: new Date().toISOString(),
      }
      setEvidenceItems((prev) => [...prev, evidence])
    },
    onError: (error) => {
      Alert.alert("Couldn't upload that file", sanitizeErrorMessage(error))
    },
  })

  const resetState = () => {
    setCurrentStep('info')
    setSelectedReason(null)
    setReasonText('')
    setEvidenceItems([])
    setTextEvidence('')
    setLinkEvidence('')
    setIsSubmitting(false)
  }

  const handleClose = () => {
    Alert.alert(
      'Cancel Dispute?',
      'Your dispute draft will be lost.',
      [
        { text: 'Keep Editing', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            resetState()
            onClose()
          },
        },
      ]
    )
  }

  const currentStepIndex = STEPS.indexOf(currentStep)

  const goNext = () => {
    if (currentStepIndex < STEPS.length - 1) {
      setCurrentStep(STEPS[currentStepIndex + 1])
    }
  }

  const goBack = () => {
    if (currentStepIndex > 0) {
      setCurrentStep(STEPS[currentStepIndex - 1])
    }
  }

  const fullReason = selectedReason === 'Other (describe below)'
    ? reasonText
    : selectedReason
      ? `${selectedReason}${reasonText ? ': ' + reasonText : ''}`
      : reasonText

  const canProceedFromReason = fullReason.trim().length >= 20

  const handleAddTextEvidence = () => {
    if (!textEvidence.trim()) return
    const evidence: LocalDisputeEvidence = {
      id: `text-${Date.now()}`,
      type: 'text',
      content: textEvidence.trim(),
      uploadedAt: new Date().toISOString(),
    }
    setEvidenceItems((prev) => [...prev, evidence])
    setTextEvidence('')
  }

  const handleAddLinkEvidence = () => {
    if (!linkEvidence.trim()) return
    const evidence: LocalDisputeEvidence = {
      id: `link-${Date.now()}`,
      type: 'link',
      content: linkEvidence.trim(),
      uploadedAt: new Date().toISOString(),
    }
    setEvidenceItems((prev) => [...prev, evidence])
    setLinkEvidence('')
  }

  const handleRemoveEvidence = (id: string) => {
    setEvidenceItems((prev) => prev.filter((e) => e.id !== id))
  }

  // The dispute exists; these items didn't save to it. Keep them so the user
  // can try again without picking the files a second time.
  const announceUnsavedEvidence = (disputeId: string, unsaved: LocalDisputeEvidence[]) => {
    const n = unsaved.length
    showToast({
      tone: 'error',
      message: `Dispute filed, but ${n} ${n === 1 ? 'piece' : 'pieces'} of evidence didn't save.`,
      action: { label: 'Try again', onPress: () => void retryUnsavedEvidence(disputeId, unsaved) },
    })
  }

  const retryUnsavedEvidence = async (disputeId: string, unsaved: LocalDisputeEvidence[]) => {
    const stillUnsaved: LocalDisputeEvidence[] = []
    for (const ev of unsaved) {
      const saved = await disputeService.uploadEvidence(disputeId, initiatorId, {
        type: ev.type,
        content: ev.content,
        description: ev.description,
      })
      if (!saved) stillUnsaved.push(ev)
    }
    if (stillUnsaved.length > 0) announceUnsavedEvidence(disputeId, stillUnsaved)
    else showToast({ tone: 'success', message: 'Evidence saved.' })
  }

  const handleSubmit = async () => {
    if (!canProceedFromReason) {
      Alert.alert('Reason Required', 'Please provide a detailed reason (at least 20 characters).')
      return
    }
    // A file still uploading isn't in the evidence list yet, so it would be
    // left out of the dispute.
    if (isUploading) {
      Alert.alert('Still uploading', 'Wait for your files to finish uploading, then submit.')
      return
    }

    Alert.alert(
      'Submit Dispute?',
      'This will notify the other party and escalate for admin review. This action cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Submit Dispute',
          style: 'destructive',
          onPress: () => submitFlight.run(async () => {
            try {
              setIsSubmitting(true)
              const dispute = await disputeService.createWorkflowDispute(
                bountyId,
                initiatorId,
                respondentId,
                stage,
                fullReason,
                evidenceItems.length > 0 ? evidenceItems : undefined
              )

              if (dispute) {
                const unsaved = dispute.failedEvidence ?? []
                resetState()
                onDisputeCreated(dispute.id)
                // After onDisputeCreated: the parent closes this Modal, and a
                // toast can't draw above an open one.
                if (unsaved.length > 0) announceUnsavedEvidence(dispute.id, unsaved)
              } else {
                Alert.alert("Couldn't create dispute", "Please try again.")
              }
            } catch (err) {
              if (err instanceof DisputeAlreadyActiveError) {
                // Trying again could never work. Close and open the dispute
                // that is already there (often filed by the other party). The
                // draft is kept in case the user comes back to it.
                onClose()
                showToast({ tone: 'info', message: 'This job already has an open dispute. Opening it now.' })
                router.push(`/dispute/${err.existingDisputeId}` as never)
                return
              }
              console.error('Error creating workflow dispute:', err)
              Alert.alert("Something went wrong", 'Something went wrong. Please try again.')
            } finally {
              setIsSubmitting(false)
            }
          }),
        },
      ]
    )
  }

  const stageLabel = stage === 'in_progress' ? 'Work In Progress' : 'Review & Verify'
  const accentColor = theme.isDark ? '#1FAE49' : theme.primary

  const renderInfoStep = () => (
    <View style={styles.stepContent}>
      <View style={styles.iconContainer}>
        <MaterialIcons name="gavel" size={48} color={theme.warningText} />
      </View>
      <Text style={styles.stepTitle}>Raise a Dispute</Text>
      <Text style={styles.stepDescription}>
        You are raising a dispute during the {stageLabel} stage for:
      </Text>
      <View style={styles.bountyCard}>
        <Text style={styles.bountyTitleText} numberOfLines={2}>{bountyTitle}</Text>
      </View>

      <View style={styles.infoBox}>
        <View style={styles.infoRow}>
          <MaterialIcons name="info" size={20} color={accentColor} />
          <Text style={styles.infoText}>Both parties will be notified immediately</Text>
        </View>
        <View style={styles.infoRow}>
          <MaterialIcons name="lock" size={20} color={accentColor} />
          <Text style={styles.infoText}>Escrow funds remain frozen during review</Text>
        </View>
        <View style={styles.infoRow}>
          <MaterialIcons name="schedule" size={20} color={accentColor} />
          <Text style={styles.infoText}>An admin will review the dispute within 24-48 hours</Text>
        </View>
        <View style={styles.infoRow}>
          <MaterialIcons name="chat" size={20} color={accentColor} />
          <Text style={styles.infoText}>Both parties can submit evidence and communicate</Text>
        </View>
      </View>

      <View style={styles.warningBox}>
        <MaterialIcons name="warning" size={20} color={theme.warningText} />
        <Text style={styles.warningText}>
          Disputes should only be raised for legitimate concerns. Frivolous disputes may affect your account standing.
        </Text>
      </View>
    </View>
  )

  const renderReasonStep = () => (
    <View style={styles.stepContent}>
      <Text style={styles.stepTitle}>What's the issue?</Text>
      <Text style={styles.stepDescription}>Select a category and provide details:</Text>

      <View style={styles.reasonsList}>
        {DISPUTE_REASONS.map((reason) => (
          <TouchableOpacity accessibilityRole="button"
            key={reason}
            style={[
              styles.reasonOption,
              selectedReason === reason && styles.reasonOptionSelected,
            ]}
            onPress={() => setSelectedReason(reason)}
          >
            <MaterialIcons
              name={selectedReason === reason ? 'radio-button-checked' : 'radio-button-unchecked'}
              size={20}
              color={selectedReason === reason ? theme.primaryLight : accentColor}
            />
            <Text style={styles.reasonOptionText}>{reason}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={styles.inputLabel}>Additional Details</Text>
      <TextInput
        style={styles.textArea}
        placeholder="Describe the issue in detail (minimum 20 characters)..."
        placeholderTextColor={theme.textDisabled}
        value={reasonText}
        onChangeText={setReasonText}
        multiline
        numberOfLines={4}
        maxLength={2000}
        textAlignVertical="top"
      />
      <Text style={[styles.charCount, fullReason.length >= 20 && styles.charCountValid]}>
        {fullReason.length}/20 minimum characters
      </Text>
    </View>
  )

  const renderEvidenceStep = () => (
    <View style={styles.stepContent}>
      <Text style={styles.stepTitle}>Add Evidence (Optional)</Text>
      <Text style={styles.stepDescription}>
        Supporting evidence strengthens your dispute. You can add more later.
      </Text>

      {/* Text evidence */}
      <Text style={styles.inputLabel}>Written Statement</Text>
      <View style={styles.evidenceInputRow}>
        <TextInput
          style={[styles.textInput, { flex: 1 }]}
          placeholder="Type a statement..."
          placeholderTextColor={theme.textDisabled}
          value={textEvidence}
          onChangeText={setTextEvidence}
        />
        <TouchableOpacity accessibilityLabel="Add" accessibilityRole="button"
          style={[styles.addButton, !textEvidence.trim() && styles.addButtonDisabled]}
          onPress={handleAddTextEvidence}
          disabled={!textEvidence.trim()}
        >
          <MaterialIcons name="add" size={20} color="#fff" />
        </TouchableOpacity>
      </View>

      {/* Link evidence */}
      <Text style={styles.inputLabel}>Link / URL</Text>
      <View style={styles.evidenceInputRow}>
        <TextInput
          style={[styles.textInput, { flex: 1 }]}
          placeholder="https://..."
          placeholderTextColor={theme.textDisabled}
          value={linkEvidence}
          onChangeText={setLinkEvidence}
          autoCapitalize="none"
          keyboardType="url"
        />
        <TouchableOpacity accessibilityLabel="Add" accessibilityRole="button"
          style={[styles.addButton, !linkEvidence.trim() && styles.addButtonDisabled]}
          onPress={handleAddLinkEvidence}
          disabled={!linkEvidence.trim()}
        >
          <MaterialIcons name="add" size={20} color="#fff" />
        </TouchableOpacity>
      </View>

      {/* File upload */}
      <TouchableOpacity accessibilityRole="button"
        style={styles.uploadButton}
        onPress={() => pickAttachment()}
        disabled={isUploading}
        accessibilityState={{ disabled: isUploading, busy: isUploading }}
      >
        {isUploading ? (
          <ActivityIndicator size="small" color={accentColor} />
        ) : (
          <MaterialIcons name="attach-file" size={20} color={accentColor} />
        )}
        <Text style={styles.uploadButtonText}>
          {isUploading ? 'Uploading…' : 'Upload Image or Document'}
        </Text>
      </TouchableOpacity>

      {/* Evidence list */}
      {evidenceItems.length > 0 && (
        <View style={styles.evidenceList}>
          <Text style={styles.evidenceCount}>{evidenceItems.length} item(s) attached</Text>
          {evidenceItems.map((item) => (
            <View key={item.id} style={styles.evidenceItem}>
              <MaterialIcons
                name={
                  item.type === 'text' ? 'text-snippet' :
                  item.type === 'link' ? 'link' :
                  item.type === 'image' ? 'image' : 'insert-drive-file'
                }
                size={20}
                color={accentColor}
              />
              <Text style={styles.evidenceItemText} numberOfLines={1}>
                {item.type === 'text' ? item.content.substring(0, 60) + '...' :
                 item.type === 'link' ? item.content :
                 item.description || 'File attached'}
              </Text>
              <TouchableOpacity accessibilityLabel="Close" accessibilityRole="button" onPress={() => handleRemoveEvidence(item.id)}>
                <MaterialIcons name="close" size={18} color={theme.errorText} />
              </TouchableOpacity>
            </View>
          ))}
        </View>
      )}
    </View>
  )

  const renderConfirmStep = () => (
    <View style={styles.stepContent}>
      <View style={styles.iconContainer}>
        <MaterialIcons name="warning" size={48} color={theme.warningText} />
      </View>
      <Text style={styles.stepTitle}>Confirm Dispute Submission</Text>

      <View style={styles.summaryCard}>
        <Text style={styles.summaryLabel}>Bounty</Text>
        <Text style={styles.summaryValue} numberOfLines={2}>{bountyTitle}</Text>

        <Text style={styles.summaryLabel}>Stage</Text>
        <Text style={styles.summaryValue}>{stageLabel}</Text>

        <Text style={styles.summaryLabel}>Reason</Text>
        <Text style={styles.summaryValue}>{fullReason}</Text>

        <Text style={styles.summaryLabel}>Evidence</Text>
        <Text style={styles.summaryValue}>
          {evidenceItems.length === 0 ? 'None (you can add more later)' : `${evidenceItems.length} item(s)`}
        </Text>
      </View>

      <View style={styles.warningBox}>
        <MaterialIcons name="warning" size={20} color={theme.warningText} />
        <Text style={styles.warningText}>
          Submitting a dispute will notify the other party and freeze the bounty for admin review. Both parties will be able to submit evidence and communicate within the dispute.
        </Text>
      </View>
    </View>
  )

  const renderStep = () => {
    switch (currentStep) {
      case 'info': return renderInfoStep()
      case 'reason': return renderReasonStep()
      case 'evidence': return renderEvidenceStep()
      case 'confirm': return renderConfirmStep()
    }
  }

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={handleClose}
    >
      {/* KeyboardAvoidingView measures against the window and does nothing
          inside a <Modal>, so the details field sat under the iOS keyboard
          (GitHub #750). See docs/KEYBOARD_AVOIDANCE_STANDARD.md. The footer
          safe-area bottom padding lives on this container (offset), not on the
          footer, so it is replaced by the keyboard overlap rather than added. */}
      <KeyboardAvoidingScreen
        style={[styles.container, { paddingTop: insets.top }]}
        offset={insets.bottom}
      >
        {/* Header */}
        <View style={styles.header}>
          <TouchableOpacity accessibilityLabel="Close" accessibilityRole="button" onPress={handleClose} style={styles.closeButton}>
            <MaterialIcons name="close" size={24} color={theme.text} />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>Open a dispute</Text>
          <View style={styles.stepIndicator}>
            <Text style={styles.stepIndicatorText}>
              {currentStepIndex + 1}/{STEPS.length}
            </Text>
          </View>
        </View>

        {/* Progress bar */}
        <View style={styles.progressBar}>
          <View style={[styles.progressFill, { width: `${((currentStepIndex + 1) / STEPS.length) * 100}%` }]} />
        </View>

        {/* Content */}
        <KeyboardAwareScrollView
          style={styles.scrollView}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 100 }]}
          showsVerticalScrollIndicator={false}
          // The focused input has to clear the pinned Back/Continue footer
          // that now rides on top of the keyboard, not just the keyboard.
          extraScrollPadding={FOOTER_CLEARANCE}
        >
          {renderStep()}
        </KeyboardAwareScrollView>

        {/* Footer buttons */}
        <View style={[styles.footer, { paddingBottom: 12 }]}>
          {currentStepIndex > 0 && (
            <TouchableOpacity accessibilityRole="button" style={styles.backBtn} onPress={goBack}>
              <MaterialIcons name="arrow-back" size={20} color={accentColor} />
              <Text style={styles.backBtnText}>Back</Text>
            </TouchableOpacity>
          )}

          <View style={{ flex: 1 }} />

          {currentStep === 'confirm' ? (
            <TouchableOpacity accessibilityRole="button"
              style={[styles.submitBtn, (isSubmitting || isUploading) && styles.submitBtnDisabled]}
              onPress={handleSubmit}
              disabled={isSubmitting || isUploading}
              accessibilityState={{ disabled: isSubmitting || isUploading, busy: isSubmitting || isUploading }}
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : isUploading ? (
                <>
                  <ActivityIndicator size="small" color="#fff" />
                  <Text style={styles.submitBtnText}>Uploading files…</Text>
                </>
              ) : (
                <>
                  <MaterialIcons name="gavel" size={20} color="#fff" />
                  <Text style={styles.submitBtnText}>Submit Dispute</Text>
                </>
              )}
            </TouchableOpacity>
          ) : (
            <TouchableOpacity accessibilityRole="button"
              style={[
                styles.nextBtn,
                currentStep === 'reason' && !canProceedFromReason && styles.nextBtnDisabled,
              ]}
              onPress={goNext}
              disabled={currentStep === 'reason' && !canProceedFromReason}
            >
              <Text style={styles.nextBtnText}>
                {currentStep === 'evidence' ? 'Review' : 'Continue'}
              </Text>
              <MaterialIcons name="arrow-forward" size={20} color="#fff" />
            </TouchableOpacity>
          )}
        </View>
      </KeyboardAvoidingScreen>
    </Modal>
  )
}

function makeStyles(theme: AppTheme) {
  const accentColor = theme.isDark ? '#1FAE49' : theme.primary
  const inputBg = theme.isDark ? 'rgba(0, 142, 42, 0.2)' : 'rgba(0, 142, 42, 0.08)'
  const inputBorder = theme.isDark ? 'rgba(31, 174, 73, 0.2)' : theme.primary

  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.background,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: 16,
      gap: 12,
      borderBottomWidth: 1,
      borderBottomColor: theme.border,
    },
    closeButton: {
      padding: 4,
    },
    headerTitle: {
      flex: 1,
      color: theme.text,
      fontSize: 18,
      fontWeight: '600',
    },
    stepIndicator: {
      backgroundColor: withAlpha(theme.warning, 0.2),
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 12,
    },
    stepIndicatorText: {
      color: theme.warningText,
      fontSize: 12,
      fontWeight: '600',
    },
    progressBar: {
      height: 3,
      backgroundColor: theme.border,
    },
    progressFill: {
      height: '100%',
      backgroundColor: theme.warning,
      borderRadius: 4,
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      padding: 20,
    },
    stepContent: {
      gap: 16,
    },
    iconContainer: {
      alignItems: 'center',
      paddingVertical: 8,
    },
    stepTitle: {
      color: theme.text,
      fontSize: 24,
      fontWeight: '700',
      textAlign: 'center',
    },
    stepDescription: {
      color: theme.text,
      fontSize: 14,
      textAlign: 'center',
      lineHeight: 20,
    },
    bountyCard: {
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.2) : withAlpha(theme.primary, 0.08),
      borderRadius: 12,
      padding: 16,
      borderWidth: 1,
      borderColor: theme.isDark ? withAlpha(theme.primary, 0.3) : theme.primary,
    },
    bountyTitleText: {
      color: theme.text,
      fontSize: 16,
      fontWeight: '600',
    },
    infoBox: {
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.15) : withAlpha(theme.primary, 0.08),
      borderRadius: 12,
      padding: 16,
      gap: 12,
    },
    infoRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    infoText: {
      flex: 1,
      color: theme.text,
      fontSize: 13,
      lineHeight: 18,
    },
    warningBox: {
      flexDirection: 'row',
      backgroundColor: theme.isDark ? withAlpha(theme.warning, 0.15) : withAlpha(theme.warning, 0.1),
      borderRadius: 12,
      padding: 14,
      gap: 12,
      alignItems: 'flex-start',
      borderWidth: 1,
      borderColor: withAlpha(theme.warning, 0.3),
    },
    warningText: {
      flex: 1,
      color: theme.warningText,
      fontSize: 12,
      lineHeight: 18,
    },
    reasonsList: {
      gap: 8,
    },
    reasonOption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.1) : withAlpha(theme.primary, 0.06),
      borderRadius: 12,
      padding: 14,
      borderWidth: 1,
      borderColor: 'transparent',
    },
    reasonOptionSelected: {
      backgroundColor: theme.surfaceSecondary,
      borderColor: theme.primary,
    },
    reasonOptionText: {
      flex: 1,
      color: theme.text,
      fontSize: 14,
    },
    inputLabel: {
      color: accentColor,
      fontSize: 12,
      fontWeight: '600',
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginTop: 4,
    },
    textArea: {
      backgroundColor: inputBg,
      borderRadius: 12,
      padding: 14,
      color: theme.text,
      fontSize: 14,
      minHeight: 100,
      borderWidth: 1,
      borderColor: inputBorder,
    },
    charCount: {
      color: theme.textSecondary,
      fontSize: 12,
      textAlign: 'right',
    },
    charCountValid: {
      color: theme.primaryLight,
    },
    evidenceInputRow: {
      flexDirection: 'row',
      gap: 8,
      alignItems: 'center',
    },
    textInput: {
      backgroundColor: inputBg,
      borderRadius: 12,
      padding: 12,
      color: theme.text,
      fontSize: 14,
      borderWidth: 1,
      borderColor: inputBorder,
    },
    addButton: {
      backgroundColor: theme.primary,
      width: 40,
      height: 40,
      borderRadius: 20,
      justifyContent: 'center',
      alignItems: 'center',
    },
    addButtonDisabled: {
      backgroundColor: theme.border,
    },
    uploadButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.3) : withAlpha(theme.primary, 0.1),
      borderRadius: 12,
      padding: 14,
      borderWidth: 1,
      borderColor: theme.isDark ? withAlpha(theme.primary, 0.3) : theme.primary,
      borderStyle: 'dashed',
    },
    uploadButtonText: {
      color: accentColor,
      fontSize: 14,
      fontWeight: '500',
    },
    evidenceList: {
      gap: 8,
      marginTop: 4,
    },
    evidenceCount: {
      color: accentColor,
      fontSize: 12,
      fontWeight: '600',
    },
    evidenceItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.2) : withAlpha(theme.primary, 0.08),
      borderRadius: 8,
      padding: 10,
      borderWidth: 1,
      borderColor: theme.isDark ? withAlpha(theme.primary, 0.15) : theme.primary,
    },
    evidenceItemText: {
      flex: 1,
      color: theme.text,
      fontSize: 13,
    },
    summaryCard: {
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.2) : withAlpha(theme.primary, 0.08),
      borderRadius: 12,
      padding: 16,
      gap: 8,
      borderWidth: 1,
      borderColor: theme.isDark ? withAlpha(theme.primary, 0.3) : theme.primary,
    },
    summaryLabel: {
      color: accentColor,
      fontSize: 12,
      fontWeight: '600',
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginTop: 4,
    },
    summaryValue: {
      color: theme.text,
      fontSize: 14,
      lineHeight: 20,
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: theme.border,
      backgroundColor: theme.background,
    },
    backBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 10,
      paddingHorizontal: 12,
    },
    backBtnText: {
      color: accentColor,
      fontSize: 14,
      fontWeight: '500',
    },
    nextBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: theme.primary,
      paddingVertical: 12,
      paddingHorizontal: 20,
      borderRadius: 12,
    },
    nextBtnDisabled: {
      backgroundColor: theme.border,
    },
    nextBtnText: {
      color: '#fff',
      fontSize: 14,
      fontWeight: '600',
    },
    submitBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: theme.warning,
      paddingVertical: 12,
      paddingHorizontal: 24,
      borderRadius: 12,
    },
    submitBtnDisabled: {
      backgroundColor: withAlpha(theme.warning, 0.4),
    },
    submitBtnText: {
      color: '#fff',
      fontSize: 14,
      fontWeight: '700',
    },
  })
}
