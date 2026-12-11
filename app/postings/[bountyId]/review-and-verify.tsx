// app/postings/[bountyId]/review-and-verify.tsx - Review & Verify Screen
import { MaterialIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    FlatList,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AttachmentViewerModal } from '../../../components/attachment-viewer-modal';
import { Avatar, AvatarFallback, AvatarImage } from '../../../components/ui/avatar';
import { ROUTES } from '../../../lib/routes';
import { analyticsService } from '../../../lib/services/analytics-service';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { bountyService } from '../../../lib/services/bounty-service';
import { normalizeReadError } from '../../../lib/utils/read-error';
import { approveAndRelease } from '../../../lib/services/completion-approval';
import { RELEASE_HELD_TITLE, isReleaseUnderReview } from '../../../lib/services/release-review';
import {
    completionService,
    type CompletionSubmission,
} from '../../../lib/services/completion-service';
import type { Bounty, Profile } from '../../../lib/services/database.types';
import { authProfileService } from '../../../lib/services/auth-profile-service';
import { ratingsService } from '../../../lib/services/ratings';
import type { Attachment } from '../../../lib/types';
import { isTransportFailure } from '../../../lib/utils/app-error';
import { getCurrentUserId } from '../../../lib/utils/data-utils';
import { getUserFriendlyError } from '../../../lib/utils/error-messages';
import { isPhase2Bounty, isV3Bounty } from '../../../lib/utils/payment-architecture';
import { isBountyPoster } from '../../../lib/utils/poster-bounty-dashboard';
import { getReviewDeadlineStatus } from '../../../lib/utils/review-deadline';
import { MIN_RATING_SAMPLE } from '../../../lib/utils/trust-summary';
import { useWallet } from '../../../lib/wallet-context';
import { KeyboardAwareScrollView } from '../../../components/ui/keyboard-avoiding';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../lib/themes/types';
import { withAlpha } from '../../../lib/utils';
import { useMemo } from 'react';
import { useSingleFlightCallback } from 'hooks/useSingleFlight';

interface ProofItem {
  id: string;
  type: 'image' | 'file';
  name: string;
  uri?: string; // local uri
  remoteUri?: string; // uploaded remote url
  size?: number;
  mimeType?: string;
  mime?: string;
}

export default function ReviewAndVerifyScreen() {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { bountyId } = useLocalSearchParams<{ bountyId?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const currentUserId = getCurrentUserId();

  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [hunterProfile, setHunterProfile] = useState<Profile | null>(null);
  // The accepted hunter whose submission is under review. Approval keys on
  // this, not on the display profile, which may fail to load.
  const [reviewHunterId, setReviewHunterId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rating, setRating] = useState(0);
  const [ratingComment, setRatingComment] = useState('');
  const [proofItems, setProofItems] = useState<ProofItem[]>([]);
  const [originalAttachments, setOriginalAttachments] = useState<ProofItem[]>([]);
  const [reviewSubmission, setReviewSubmission] = useState<CompletionSubmission | null>(null);
  const [isLoadingProof, setIsLoadingProof] = useState(false);
  const [proofLoadError, setProofLoadError] = useState<string | null>(null);
  const [selectedAttachment, setSelectedAttachment] = useState<Attachment | null>(null);
  const [isViewerVisible, setIsViewerVisible] = useState(false);
  const [isRequestingRevision, setIsRequestingRevision] = useState(false);
  // Reserve the confirmation while its dialog is open, and consume it on success.
  const approvingRef = useRef(false);
  const { releaseFunds } = useWallet();
  const ratingPromptLoggedRef = useRef(false);

  useEffect(() => {
    loadBounty();
  }, [bountyId]);

  useEffect(() => {
    if (reviewSubmission?.status === 'pending' && !ratingPromptLoggedRef.current && bounty?.id) {
      ratingPromptLoggedRef.current = true;
      void analyticsService
        .trackEvent('rating_prompt_shown', { bountyId: String(bounty.id), role: 'poster' })
        .catch(() => {});
    }
  }, [reviewSubmission, bounty?.id]);

  useEffect(() => {
    if (bounty) {
      loadReviewSubmission();
      loadHunterProfile();
    }
  }, [bounty]);

  const loadBounty = async () => {
    try {
      setIsLoading(true);
      setError(null);
      const id = Array.isArray(bountyId) ? bountyId[0] : bountyId;
      if (!id) {
        throw new Error('Invalid bounty id');
      }
      // throwOnError: a failed read lands in the catch below as "couldn't
      // load"; only a confirmed missing row says the bounty isn't there.
      const data = await bountyService.getById(id, { throwOnError: true });

      if (!data) {
        setError("This bounty isn't available any more.");
        return;
      }

      // Not the poster: hand off to the bounty router, which sends them to the
      // surface that IS theirs (hunter hub or the public view). The previous
      // "Access Denied" alert plus router.back() dead-ended anyone who reached
      // this URL from a notification or a shared link.
      if (!isBountyPoster(data, currentUserId)) {
        router.replace({ pathname: '/bounty/[id]', params: { id } });
        return;
      }

      setBounty(data);
    } catch (err) {
      console.error('Error loading bounty:', err);
      setError(normalizeReadError(err, { operation: 'bounty.load', workflow: 'bounty' }).message);
    } finally {
      setIsLoading(false);
    }
  };

  const loadOriginalAttachments = () => {
    const attachmentsJson = (bounty as any)?.attachments_json;
    if (!attachmentsJson) {
      setOriginalAttachments([]);
      return;
    }
    try {
      const parsed = JSON.parse(attachmentsJson);
      setOriginalAttachments(
        Array.isArray(parsed)
          ? parsed.map((attachment: any, index: number) => ({
              id: attachment.id || `bounty-attachment-${index}`,
              type: (attachment.mimeType || attachment.name || '').includes('image')
                ? 'image'
                : 'file',
              name: attachment.name || 'Original attachment',
              uri: attachment.uri,
              remoteUri: attachment.remoteUri,
              size: attachment.size,
              mimeType: attachment.mimeType,
              mime: attachment.mimeType,
            }))
          : []
      );
    } catch {
      setOriginalAttachments([]);
    }
  };

  const getAcceptedHunterId = async (): Promise<string | null> => {
    if (bounty?.accepted_by) return String(bounty.accepted_by);
    if (!bounty?.id) return null;
    const requests = await bountyRequestService.getAll({
      bountyId: String(bounty.id),
      status: 'accepted',
    });
    return requests[0]?.hunter_id ? String(requests[0].hunter_id) : null;
  };

  const loadReviewSubmission = async () => {
    if (!bounty) return;
    setIsLoadingProof(true);
    setProofLoadError(null);
    try {
      loadOriginalAttachments();
      const hunterId = await getAcceptedHunterId();
      if (!hunterId) {
        throw new Error('No accepted hunter is assigned to this bounty.');
      }
      const submission = await completionService.getSubmissionForReview(
        String(bounty.id),
        hunterId
      );
      setReviewHunterId(hunterId);
      setReviewSubmission(submission);
      setProofItems((submission?.proof_items ?? []) as ProofItem[]);
    } catch (loadError) {
      console.error('Error loading completion proof:', loadError);
      setReviewSubmission(null);
      setProofItems([]);
      setProofLoadError(
        loadError instanceof Error
          ? loadError.message
          : 'Unable to load completion proof. Please try again.'
      );
    } finally {
      setIsLoadingProof(false);
    }
  };

  // Display only. Reads public_profiles (the cross-user view); the legacy
  // profileService REST route doesn't exist, so it always came back null.
  const loadHunterProfile = async () => {
    try {
      const hunterId = await getAcceptedHunterId();

      if (hunterId) {
        const publicProfile = await authProfileService.getProfileById(hunterId);
        if (!publicProfile) {
          setHunterProfile(null);
          return;
        }
        const profile = {
          id: publicProfile.id,
          username: publicProfile.username,
          avatar_url: publicProfile.avatar,
        } as Profile;

        try {
          const stats = await ratingsService.getAggregatedStats(hunterId);
          setHunterProfile({
            ...profile,
            averageRating: stats.averageRating,
            ratingCount: stats.ratingCount,
          });
        } catch {
          setHunterProfile(profile);
        }
      }
    } catch (err) {
      console.error('Error loading hunter profile:', err);
    }
  };

  const openAttachment = async (item: ProofItem) => {
    // Convert ProofItem to Attachment format for the viewer
    const attachment: Attachment = {
      id: item.id,
      name: item.name,
      uri: item.uri || '',
      remoteUri: item.remoteUri,
      mimeType: item.mimeType || item.mime,
      mime: item.mimeType || item.mime,
      size: item.size,
      status: 'uploaded',
    };
    setSelectedAttachment(attachment);
    setIsViewerVisible(true);
  };

  const handleRequestRevision = async () => {
    if (!bounty) return;

    if (!ratingComment || ratingComment.trim().length === 0) {
      Alert.alert('Feedback Required', 'Please provide feedback about what needs to be revised.');
      return;
    }

    Alert.alert(
      'Request Revision',
      'Are you sure you want to request revisions? This will notify the hunter that changes are needed.',
      [
        {
          text: 'Cancel',
          style: 'cancel',
        },
        {
          text: 'Request Revision',
          style: 'destructive',
          onPress: async () => {
            try {
              setIsRequestingRevision(true);

              // Get the submission to find its ID
              if (!reviewSubmission?.id || reviewSubmission.status !== 'pending') {
                throw new Error('There is no pending submission available for revision.');
              }

              // Request revision via completion service
              await completionService.requestRevision(reviewSubmission.id, ratingComment.trim());

              Alert.alert(
                'Revision Requested',
                'The hunter has been notified that revisions are needed.',
                [
                  {
                    text: 'OK',
                    onPress: () => router.back(),
                  },
                ]
              );
            } catch (err) {
              console.error('Error requesting revision:', err);
              // Our own sentences pass through; raw server text never does.
              Alert.alert("Something went wrong", getUserFriendlyError(err).message);
            } finally {
              setIsRequestingRevision(false);
            }
          },
        },
      ]
    );
  };

  const handleRatingPress = (value: number) => {
    setRating(value);
  };

  // Single-flight: a double tap approves and releases once (useSingleFlightCallback).
  const handleApprove = useSingleFlightCallback(async (): Promise<boolean> => {
    // Rating is optional -- approving and releasing payment must never
    // depend on it. A poster who skips (rating stays 0) still gets a
    // rating_reminder notification ~24h later if they never come back to
    // rate the hunter (see fn_remind_pending_hunter_ratings).
    if (
      !bounty ||
      !reviewHunterId ||
      !reviewSubmission?.id ||
      reviewSubmission.status !== 'pending'
    ) {
      Alert.alert(
        'Submission Required',
        "Load the hunter's pending completion submission before approving."
      );
      return false;
    }
    if (String(reviewSubmission.hunter_id) !== String(reviewHunterId)) {
      Alert.alert(
        'Submission Mismatch',
        'The completion submission does not belong to the accepted hunter.'
      );
      return false;
    }

    try {
      setIsRequestingRevision(true); // Reuse this state for loading

      // For consistency: release funds first, then approve submission, then submit rating
      const ok = await approveAndRelease({
        bountyId: String(bounty.id),
        hunterId: reviewHunterId,
        title: bounty.title || `Bounty ${bounty.id}`,
        isForHonor: Boolean(bounty.is_for_honor),
        amount: Number(bounty.amount ?? 0),
        posterId: currentUserId,
        architecture: isV3Bounty(bounty) ? 'v3' : isPhase2Bounty(bounty) ? 'v2' : 'v1',
        releaseFn: releaseFunds,
        approveFn: async (id: string) => {
          await completionService.approveSubmission(id);
          return true;
        },
        // No notifyFn: the hunter's rating prompt is enqueued by the
        // `trg_completion_review_notification` database trigger when the
        // submission flips to 'approved'. Enqueueing it here never worked —
        // notifications_outbox is service-role only (RLS enabled, no policies),
        // so the insert was rejected and the failure logged to console.
      });

      // false: the release wasn't confirmed (refused, or its answer was lost),
      // and the work was left unapproved. Not a confirmed failure either.
      if (!ok) {
        Alert.alert(
          'Payment not confirmed',
          "We couldn't confirm the payment went through. Check the job's payment status before trying again."
        );
        return false;
      }

      // Rating is optional and submitted only after approval/payout already
      // succeeded above -- never a precondition for either.
      const targetHunterId = reviewHunterId || bounty.accepted_by;
      const trimmedComment = ratingComment.trim();
      if (rating === 0) {
        void analyticsService
          .trackEvent('rating_skipped', { bountyId: String(bounty.id), role: 'poster' })
          .catch(() => {});
      } else if (targetHunterId) {
        try {
          await completionService.submitRating({
            bounty_id: String(bounty.id),
            from_user_id: currentUserId,
            to_user_id: targetHunterId,
            rating,
            comment: trimmedComment || undefined,
          });
          void analyticsService
            .trackEvent('rating_submitted', {
              bountyId: String(bounty.id),
              role: 'poster',
              rating,
              hasComment: trimmedComment.length > 0,
            })
            .catch(() => {});
          if (trimmedComment.length > 0) {
            void analyticsService
              .trackEvent('review_submitted', { bountyId: String(bounty.id), role: 'poster' })
              .catch(() => {});
          }
        } catch (ratingErr) {
          // Work is already approved and paid -- a rating failure here must
          // never look like the approval itself failed.
          console.error('Error submitting rating (approval already succeeded):', ratingErr);
        }
      }

      Alert.alert('Work Approved', 'The work has been approved and the hunter will be paid.', [
        {
          text: 'OK',
          onPress: () => {
            const id = Array.isArray(bountyId) ? bountyId[0] : bountyId;
            if (id)
              router.push({
                pathname: '/postings/[bountyId]/payout',
                params: { bountyId: String(id) },
              });
          },
        },
      ]);
      return true;
    } catch (err) {
      console.error('Error approving completion:', err);
      if (isReleaseUnderReview(err)) {
        Alert.alert(RELEASE_HELD_TITLE, err.message);
      } else if ((err as { name?: unknown } | null)?.name === 'ApprovalNotRecordedError') {
        // The money moved; only recording the approval failed
        // (completion-approval's ApprovalNotRecordedError).
        Alert.alert('Payment sent', (err as Error).message);
      } else if (isTransportFailure(err)) {
        Alert.alert('Not confirmed', "We couldn't confirm this went through. Check the job before trying again.");
      } else {
        // A plain reason (no payout account, session expired) or a sentence
        // for anything raw: never Postgres text.
        Alert.alert('Something went wrong', getUserFriendlyError(err).message);
      }
      return false;
    } finally {
      setIsRequestingRevision(false);
    }
  });

  // Approving releases the payment and cannot be undone, so it is confirmed
  // first, in the same words as PosterReviewModal's payout step. It used to
  // run on one tap of "Approve and continue to payment". This screen is still
  // reachable from lib/navigation/manage-route.ts; the job page itself now
  // opens PosterReviewModal instead.
  const handleNext = () => {
    if (!bounty || approvingRef.current) return;
    approvingRef.current = true;
    let confirmationAnswered = false;
    const forHonor = Boolean(bounty.is_for_honor);
    const amount = Number(bounty.amount ?? 0);
    const name = hunterProfile?.username || 'the hunter';
    const amountText = amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    Alert.alert(
      forHonor ? 'Mark this job complete?' : 'Complete and release payment?',
      forHonor
        ? 'Completing this bounty will mark the work as finished for honor and alert the hunter. Once you continue, this action cannot be undone.'
        : `This will mark the bounty as completed and release ${amountText} to ${name}. Once you continue, this action cannot be undone.`,
      [
        {
          text: 'Back to review',
          style: 'cancel',
          onPress: () => {
            confirmationAnswered = true;
            approvingRef.current = false;
          },
        },
        {
          text: forHonor ? 'Mark complete' : 'Release payment',
          onPress: () => {
            if (confirmationAnswered) return;
            confirmationAnswered = true;
            void handleApprove().then(
              approved => {
                if (!approved) approvingRef.current = false;
              },
              () => {
                approvingRef.current = false;
              }
            );
          },
        },
      ]
    );
  };

  const formatFileSize = (bytes?: number) => {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const renderProofItem = ({ item }: { item: ProofItem }) => (
    <View style={styles.proofItem}>
      <View style={styles.proofIcon}>
        <MaterialIcons
          name={item.type === 'image' ? 'image' : 'insert-drive-file'}
          size={32}
          color={theme.primaryLight}
        />
      </View>
      <View style={styles.proofInfo}>
        <Text style={styles.proofName} numberOfLines={1}>
          {item.name}
        </Text>
        <Text style={styles.proofSize}>{formatFileSize(item.size)}</Text>
      </View>
      <TouchableOpacity accessibilityRole="button" style={styles.viewButton} onPress={() => openAttachment(item)}>
        <MaterialIcons name="visibility" size={20} color={theme.primaryLight} />
      </TouchableOpacity>
    </View>
  );

  const reviewDeadline =
    reviewSubmission?.status === 'pending'
      ? getReviewDeadlineStatus(reviewSubmission.submitted_at, 'poster', new Date(), {
          otherName: hunterProfile?.username ?? null,
          escalatedAt: reviewSubmission.review_escalated_at ?? null,
        })
      : null;

  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={theme.primaryLight} />
        <Text style={styles.loadingText}>Loading…</Text>
      </View>
    );
  }

  if (error || !bounty) {
    return (
      <View style={styles.errorContainer}>
        <MaterialIcons name="error-outline" size={48} color={theme.errorText} />
        <Text style={styles.errorText}>{error || 'Bounty not found'}</Text>
        <TouchableOpacity accessibilityRole="button" style={styles.retryButton} onPress={loadBounty}>
          <Text style={styles.retryButtonText}>Try again</Text>
        </TouchableOpacity>
        <TouchableOpacity accessibilityRole="button"
          style={styles.backButton}
          onPress={() =>
            router.push({
              pathname: ROUTES.TABS.BOUNTY_APP,
              params: { tab: 'messages', initialTab: 'myPostings' },
            } as any)
          }
        >
          <Text style={styles.backButtonText}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top }]}>
        <TouchableOpacity accessibilityLabel="Go back" accessibilityRole="button"
          style={styles.backIcon}
          onPress={() =>
            router.push({
              pathname: ROUTES.TABS.BOUNTY_APP,
              params: { tab: 'messages', initialTab: 'myPostings' },
            } as any)
          }
        >
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Review the work</Text>
      </View>

      <KeyboardAwareScrollView
        style={styles.scrollView}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 80 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Hunter Profile Section */}
        {hunterProfile && (
          <View style={styles.hunterCard}>
            <View style={styles.hunterInfo}>
              <Avatar style={styles.hunterAvatar}>
                <AvatarImage src={hunterProfile.avatar_url} alt={hunterProfile.username} />
                <AvatarFallback>
                  <Text style={styles.avatarFallbackText}>
                    {hunterProfile.username?.charAt(0)?.toUpperCase() || '?'}
                  </Text>
                </AvatarFallback>
              </Avatar>
              <View style={styles.hunterDetails}>
                <Text style={styles.hunterName}>{hunterProfile.username || 'Unknown Hunter'}</Text>
                {hunterProfile.averageRating &&
                  (hunterProfile.ratingCount || 0) >= MIN_RATING_SAMPLE && (
                  <View style={styles.ratingRow}>
                    <MaterialIcons name="star" size={16} color={theme.warningText} />
                    <Text style={styles.hunterRating}>
                      {hunterProfile.averageRating.toFixed(1)} ({hunterProfile.ratingCount || 0})
                    </Text>
                  </View>
                )}
              </View>
            </View>
          </View>
        )}

        {/* Bounty Info */}
        <View style={styles.bountyInfoCard}>
          <Text style={styles.bountyTitle} numberOfLines={2}>
            {bounty.title}
          </Text>
          <Text style={styles.bountyAmount}>
            {bounty.is_for_honor ? 'For Honor' : `$${bounty.amount}`}
          </Text>
        </View>

        {/* Review deadline: the same window the hunter sees (trust-spine T6). */}
        {reviewDeadline && (
          <View
            style={[styles.deadlineCard, reviewDeadline.overdue && styles.deadlineCardOverdue]}
            accessibilityRole="text"
          >
            <MaterialIcons
              name={reviewDeadline.overdue ? 'support-agent' : 'schedule'}
              size={18}
              color={reviewDeadline.overdue ? theme.errorText : theme.warningText}
            />
            <Text style={styles.deadlineText}>{reviewDeadline.message}</Text>
          </View>
        )}

        {/* Proof/Attachments Section */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Hunter’s proof of work</Text>
          <Text style={styles.sectionSubtitle}>
            Submitted by the accepted hunter for this completion
          </Text>
          {isLoadingProof ? (
            <View style={styles.emptyProof}>
              <ActivityIndicator size="small" color={theme.primaryLight} />
              <Text style={styles.emptyProofText}>Loading proof of work…</Text>
            </View>
          ) : proofLoadError ? (
            <View style={styles.emptyProof}>
              <MaterialIcons name="error-outline" size={48} color={theme.warningText} />
              <Text style={styles.emptyProofText}>{proofLoadError}</Text>
              <TouchableOpacity accessibilityRole="button" style={styles.retryButton} onPress={loadReviewSubmission}>
                <Text style={styles.retryButtonText}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : proofItems.length > 0 ? (
            <FlatList
              data={proofItems}
              renderItem={renderProofItem}
              keyExtractor={item => item.id}
              scrollEnabled={false}
              contentContainerStyle={styles.proofList}
            />
          ) : (
            <View style={styles.emptyProof}>
              <MaterialIcons name="folder-open" size={48} color={theme.primaryLight} />
              <Text style={styles.emptyProofText}>
                The hunter submitted no proof for this completion.
              </Text>
            </View>
          )}
        </View>

        {originalAttachments.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Files from your post</Text>
            <Text style={styles.sectionSubtitle}>Files attached when this bounty was posted</Text>
            <FlatList
              data={originalAttachments}
              renderItem={renderProofItem}
              keyExtractor={item => item.id}
              scrollEnabled={false}
              contentContainerStyle={styles.proofList}
            />
          </View>
        )}

        {/* Rating Section */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Rate the work (optional)</Text>
          <Text style={styles.sectionSubtitle}>
            A quick rating helps other posters choose this hunter. You can skip this and approving still releases payment right away.
          </Text>

          {/* Star Rating */}
          <View style={styles.ratingContainer}>
            {[1, 2, 3, 4, 5].map(star => (
              <TouchableOpacity accessibilityRole="button"
                key={star}
                onPress={() => handleRatingPress(star)}
                style={styles.starButton}
              >
                <MaterialIcons
                  name={star <= rating ? 'star' : 'star-border'}
                  size={40}
                  color={star <= rating ? theme.warningText : theme.primaryLight}
                />
              </TouchableOpacity>
            ))}
          </View>

          {rating > 0 && (
            <Text style={styles.ratingText}>
              {rating === 1 && 'Poor'}
              {rating === 2 && 'Fair'}
              {rating === 3 && 'Good'}
              {rating === 4 && 'Very Good'}
              {rating === 5 && 'Excellent'}
            </Text>
          )}

          {/* Optional Comment */}
          <Text style={styles.commentLabel}>Add a comment (optional)</Text>
          <TextInput
            style={styles.commentInput}
            placeholder="Share your experience with this hunter..."
            placeholderTextColor={withAlpha(theme.primary, 0.4)}
            value={ratingComment}
            onChangeText={setRatingComment}
            multiline
            numberOfLines={4}
          />
        </View>

        {/* Action Buttons */}
        <View style={styles.buttonContainer}>
          {/* Request Revision Button */}
          <TouchableOpacity accessibilityRole="button"
            style={[styles.revisionButton, isRequestingRevision && styles.revisionButtonDisabled]}
            onPress={handleRequestRevision}
            disabled={
              isRequestingRevision ||
              isLoadingProof ||
              !!proofLoadError ||
              reviewSubmission?.status !== 'pending'
            }
          >
            {isRequestingRevision ? (
              <ActivityIndicator size="small" color={theme.text} />
            ) : (
              <>
                <MaterialIcons name="edit" size={20} color={theme.text} />
                <Text style={styles.revisionButtonText}>Request changes</Text>
              </>
            )}
          </TouchableOpacity>

          {/* Next Button */}
          <TouchableOpacity accessibilityRole="button"
            style={[
              styles.nextButton,
              (isRequestingRevision ||
                isLoadingProof ||
                !!proofLoadError ||
                reviewSubmission?.status !== 'pending') &&
                styles.revisionButtonDisabled,
            ]}
            onPress={handleNext}
            disabled={
              isRequestingRevision ||
              isLoadingProof ||
              !!proofLoadError ||
              reviewSubmission?.status !== 'pending'
            }
          >
            <Text style={styles.nextButtonText}>Approve and continue to payment</Text>
            <MaterialIcons name="arrow-forward" size={20} color={theme.onPrimary} />
          </TouchableOpacity>
        </View>
      </KeyboardAwareScrollView>

      {/* Attachment Viewer Modal */}
      <AttachmentViewerModal
        visible={isViewerVisible}
        attachment={selectedAttachment}
        onClose={() => {
          setIsViewerVisible(false);
          setSelectedAttachment(null);
        }}
      />
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  deadlineCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: withAlpha(theme.warning, 0.12),
    borderColor: withAlpha(theme.warning, 0.35),
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  deadlineCardOverdue: {
    backgroundColor: withAlpha(theme.error, 0.12),
    borderColor: withAlpha(theme.error, 0.35),
  },
  deadlineText: {
    flex: 1,
    color: theme.text,
    fontSize: 14,
    lineHeight: 20,
  },
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
  },
  loadingText: {
    color: withAlpha(theme.text, 0.8),
    fontSize: 14,
  },
  errorContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
    padding: 24,
  },
  errorText: {
    color: theme.errorText,
    fontSize: 16,
    textAlign: 'center',
  },
  retryButton: {
    backgroundColor: theme.primary,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
    marginTop: 16,
  },
  retryButtonText: {
    color: theme.onPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  backButtonText: {
    color: theme.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: theme.background,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  backIcon: {
    padding: 8,
    marginRight: 8,
  },
  headerTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
    flex: 1,
  },
  scrollView: {
    flex: 1,
    backgroundColor: theme.background,
  },
  content: {
    padding: 16,
    backgroundColor: theme.background,
  },
  hunterCard: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.border,
    marginBottom: 16,
  },
  hunterInfo: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  hunterAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    marginRight: 12,
  },
  avatarFallbackText: {
    fontSize: 20,
    fontWeight: '600',
    color: theme.primaryLight,
  },
  hunterDetails: {
    flex: 1,
  },
  hunterName: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 4,
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  hunterRating: {
    color: theme.warningText,
    fontSize: 14,
    fontWeight: '500',
  },
  bountyInfoCard: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.border,
    marginBottom: 16,
  },
  bountyTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 8,
  },
  bountyAmount: {
    color: theme.primaryLight,
    fontSize: 24,
    fontWeight: '700',
  },
  section: {
    marginBottom: 24,
  },
  sectionTitle: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 4,
  },
  sectionSubtitle: {
    color: theme.primaryLight,
    fontSize: 12,
    marginBottom: 12,
  },
  proofList: {
    gap: 8,
  },
  proofItem: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: theme.border,
  },
  proofIcon: {
    width: 48,
    height: 48,
    borderRadius: 8,
    backgroundColor: theme.surfaceSecondary,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  proofInfo: {
    flex: 1,
  },
  proofName: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 4,
  },
  proofSize: {
    color: theme.primaryLight,
    fontSize: 12,
  },
  viewButton: {
    padding: 8,
  },
  emptyProof: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: theme.border,
  },
  emptyProofText: {
    color: theme.primaryLight,
    fontSize: 14,
    marginTop: 12,
  },
  ratingContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
    marginVertical: 16,
  },
  starButton: {
    padding: 4,
  },
  ratingText: {
    color: theme.warningText,
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 16,
  },
  commentLabel: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 8,
  },
  commentInput: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
    color: theme.text,
    fontSize: 14,
    borderWidth: 1,
    borderColor: theme.border,
    minHeight: 100,
    textAlignVertical: 'top',
  },
  buttonContainer: {
    gap: 12,
    marginTop: 8,
  },
  revisionButton: {
    backgroundColor: theme.surfaceSecondary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 12,
    gap: 8,
  },
  revisionButtonDisabled: {
    backgroundColor: withAlpha(theme.warning, 0.5),
  },
  revisionButtonText: {
    color: theme.text,
    fontSize: 15,
    fontWeight: '600',
  },
  nextButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    borderRadius: 12,
    gap: 8,
  },
  nextButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
});
}
