import MaterialIcons from "@expo/vector-icons/MaterialIcons"
import { BountyRequirementsSummary } from './bounty-requirements-summary'
import { useRouter } from "expo-router"
import { useAppThemeContext } from '../lib/themes/AppThemeContext'
import type { AppTheme } from '../lib/themes/types'
import { formatCategoryLabel } from 'lib/utils/data-utils'
import { formatPostedAgo } from 'lib/utils/format-relative-date'
import { describeJobWhen } from 'lib/utils/job-when'
import { shareBounty } from "lib/utils/share-utils"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  Alert,
  Animated,
  Dimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View
} from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useAuthContext } from "../hooks/use-auth-context"
import { useEmailCodeRequired } from "../hooks/use-email-code-gate"
import { isEmailCodeRequiredError, openEmailCodeSheet } from "../lib/services/email-code-gate"
import { useNormalizedProfile } from '../hooks/useNormalizedProfile'
import { formatExactAddress, useBountyExactLocation } from '../hooks/useBountyExactLocation'
import { formatPublicLocation } from '../lib/utils/public-location'
import { useHapticFeedback } from '../lib/haptic-feedback'
import { bountyRequestService } from "../lib/services/bounty-request-service"
import { bountyService } from '../lib/services/bounty-service'
import { markHunterActivated } from '../lib/analytics/lifecycle'
import { analyticsService } from '../lib/services/analytics-service'
import { EDIT_BOUNTY_COPY, trackBountyEditEntry } from './own-bounty-edit-button'
import type { AttachmentMeta, Bounty } from '../lib/services/database.types'
import { storageService } from '../lib/services/storage-service'
import type { BountyScheduleType } from '../lib/types'
import { AttachmentViewerModal } from './attachment-viewer-modal'
import { DetailHeader } from './bounty-detail/detail-header'
import { DetailRows, FileRows, type DetailRow } from './bounty-detail/detail-rows'
import { OfferStep } from './bounty-detail/offer-step'
import { PhotoCarousel } from './bounty-detail/photo-carousel'
import { PosterAndFunding } from './bounty-detail/poster-and-funding'
import { RewardSummary } from './bounty-detail/reward-summary'
import { HEADER_HEIGHT, makeDetailStyles, SHEET_PADDING } from './bounty-detail/styles'
import { ReportModal } from "./ReportModal"
import { ZipLocationModal } from './zip-location-modal'
import { IdRequirementModal } from './id-requirement-modal'
import { markTrustContentSurface } from '../lib/analytics/trust-content'
import { classifyApplyFailure } from '../lib/utils/apply-failure'
import { useApplyLocationGate } from '../hooks/useApplyLocationGate'
import { useMarkBountyDetailOpen } from '../hooks/useOpenBountyDetail'
import { useRealtimeRefresh } from '../hooks/useRealtimeRefresh'
import { AppModal, type ModalOrigin } from './ui/app-modal'
import { useAndroidKeyboardOverlap, useKeyboardInset } from './ui/keyboard-avoiding'
import { LiveScope, LiveText } from './ui/live-motion'
import { InlineLoader } from './ui/loading'
import { trustSafetyStrings } from '../lib/strings/trust-safety'
import { getApplicationSafetyMessage } from '../lib/utils/bounty-lifecycle'
import { checkApplicationMessage } from '../lib/utils/application-message-rules'
import { useSingleFlightCallback } from 'hooks/useSingleFlight'
import { OFFER_COPY } from '../lib/strings/offer-copy'
import { getPitchPrompt, getPitchRequirement, PITCH_REQUIRED_MIN_LENGTH } from '../lib/utils/pitch-requirement'
import { resendVerification } from '../lib/services/auth-service'
import { farOfferMiles } from '../lib/utils/far-offer'
import { firstName } from '../lib/my-jobs/format'
import { describeTakeHome, feedTakeHome, offerToldEitherWay } from '../lib/utils/hunter-stage-copy'
import { releasesToBountyWallet } from '../lib/utils/payment-architecture'

/** Strip of the feed left visible above the sheet, below the status bar. */
const SHEET_TOP_GAP = 48
/** The same while the keyboard is up, or on a very short window. */
const SHEET_TOP_GAP_TIGHT = 8
/** On tablets and the web the sheet stops growing here. */
const SHEET_MAX_HEIGHT = 900
/** Window height below which the sheet takes all it can and the pay leads. */
const SHORT_WINDOW = 520
/** Text scale (system font size) at which the safety line scrolls with the job. */
const NOTES_SCROLL_FONT_SCALE = 1.5
/** Card height below which it does too (the audit's 200% text: a 195x422 web viewport). */
const NOTES_SCROLL_CARD_UNDER = 520

interface BountyDetailModalProps {
  bounty: {
    id: string | number
    username?: string
    title: string
    price: number
    distance: number | null
    description?: string
    user_id?: string | null
    poster_id?: string | null
    work_type?: 'online' | 'in_person'
    attachments?: AttachmentMeta[]
    attachments_json?: string
    poster_avatar?: string
    /**
     * Legacy free-text schedule field. The current post flow no longer collects
     * it (it always writes ''), so only pre-rewrite rows have a value — the
     * structured `schedule_*` fields below are the live source of timing info.
     */
    timeline?: string
    schedule_type?: BountyScheduleType | null
    start_date?: string | null
    end_date?: string | null
    latest_arrival_time?: string | null
    duration_minutes?: number | null
    conditional_end_note?: string | null
    skills_required?: string
    /** Public "City, ST" label. Never the street address — see lib/utils/public-location. */
    location?: string
    neighborhood?: string | null
    accepted_by?: string | null
    is_time_sensitive?: boolean
    deadline?: string
    status?: string
    is_for_honor?: boolean
    /** bounties.payment_architecture_version: decides the "how you get paid" sentence. */
    payment_architecture_version?: number | null
    category?: string
    updated_at?: string | null
    requirements_payload?: import('../lib/capabilities').BountyRequirementsInput | null
    created_at?: string
    /** 0-based index in the feed's rendered order, for bounty_viewed's
     * position_in_list. See components/bounty-feed.tsx. */
    position_in_list?: number
    /** bounty-ranking-v2 experiment arm, when this card came from the ranked feed. */
    ranking_variant?: 'control' | 'test'
    /** Pre-jitter rank_score from the ranking-v2 formula, for debugging. */
    rank_score?: number
  }
  onClose: () => void
  onNavigateToChat?: (conversationId: string) => void
  /** Window rect of the card that was tapped, so the detail grows out of it. */
  origin?: ModalOrigin | null
}

/** A freshly read row over what the sheet has. The row's reward is `amount`; the sheet's is `price`. */
function withServerRow(
  shown: BountyDetailModalProps['bounty'],
  row: Bounty
): BountyDetailModalProps['bounty'] {
  return {
    ...shown,
    ...(row as unknown as Partial<BountyDetailModalProps['bounty']>),
    price: Number(row.amount ?? shown.price),
  }
}

export function BountyDetailModal({ bounty: initialBounty, onClose, onNavigateToChat, origin }: BountyDetailModalProps) {
  const router = useRouter()
  const { isEmailVerified, session } = useAuthContext()
  const needsEmailCode = useEmailCodeRequired()
  const currentUserId = session?.user?.id ?? null
  const { triggerHaptic } = useHapticFeedback()
  const { theme } = useAppThemeContext()
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  const insets = useSafeAreaInsets()
  const [visible, setVisible] = useState(true)
  const [isApplying, setIsApplying] = useState(false)
  const [hasApplied, setHasApplied] = useState(false)
  const [requestStatus, setRequestStatus] = useState<string | null>(null)
  const [showReportModal, setShowReportModal] = useState(false)
  // The poster requires ID verification and the server said this hunter
  // isn't verified: offer the fix rather than a dead-end alert.
  const [showIdRequirementModal, setShowIdRequirementModal] = useState(false)
  // The offer step (note + Send offer) is open over the job.
  const [composing, setComposing] = useState(false)
  // The title has scrolled under the header, which then shows it.
  const [titleHidden, setTitleHidden] = useState(false)
  const statusHeightRef = useRef(0)
  const titleEndRef = useRef(Number.POSITIVE_INFINITY)
  const [applicationMessage, setApplicationMessage] = useState('')
  // The server's reason the last send was refused for the message (#1078);
  // cleared as soon as they edit it.
  const [messageServerError, setMessageServerError] = useState<string | null>(null)
  const messageCheck = checkApplicationMessage(applicationMessage)
  const messageError = !messageCheck.ok ? messageCheck.message : messageServerError
  // SBA-02: ZIP before applying to in-person work with no saved location.
  const applyLocationGate = useApplyLocationGate(currentUserId)
  const sheetRef = useRef<View>(null)
  // Local state to hold a fuller bounty object if we need to fetch details
  const [detailBounty, setDetailBounty] = useState<typeof initialBounty | null>(initialBounty as any)

  // Effective bounty used through the component (prefer fetched detail). The
  // distance is the opening card's, which works it out again if the job moves.
  const bounty = detailBounty ? { ...detailBounty, distance: initialBounty.distance } : initialBounty
  // The same "why you?" rule as the job page's offer sheet (#1168): at $150+
  // a note of PITCH_REQUIRED_MIN_LENGTH characters is required. The feed sent
  // blank offers on those jobs because only the job page checked it.
  const pitchRequired =
    getPitchRequirement({ amount: Number(bounty.price), is_for_honor: bounty.is_for_honor }) === 'required'
  const pitchLength = applicationMessage.trim().length
  const pitchTooShort = pitchRequired && pitchLength < PITCH_REQUIRED_MIN_LENGTH
  // Shown once they tap Send offer with a note that is too short, as on the job page.
  const [pitchTried, setPitchTried] = useState(false)
  const pitchError = pitchTried && pitchTooShort ? OFFER_COPY.pitchTooShort(PITCH_REQUIRED_MIN_LENGTH) : null
  const resendInFlightRef = useRef(false)
  // The sheet outlives changes to the card's place on the board.
  useMarkBountyDetailOpen()

  // Resolve poster identity - prefer poster_id, fall back to user_id for compatibility
  const [displayUsername, setDisplayUsername] = useState<string>(bounty.username || '')
  const posterId = bounty.poster_id || bounty.user_id
  const { profile: normalizedPoster, loading: profileLoading } = useNormalizedProfile(posterId ? String(posterId) : undefined)
  // Everyone sees the neighborhood/city. Only the poster and the accepted
  // hunter get the street address, from the access-checked RPC.
  const isLocationParticipant =
    currentUserId != null &&
    (String(posterId ?? '') === String(currentUserId) || String(bounty.accepted_by ?? '') === String(currentUserId))
  const { exact: exactLocation } = useBountyExactLocation(bounty.id, isLocationParticipant, bounty.updated_at)
  const locationText = formatExactAddress(exactLocation) || formatPublicLocation(bounty)
  const [actualAttachments, setActualAttachments] = useState<AttachmentMeta[]>([])
  const [cachedImageUris, setCachedImageUris] = useState<Record<string, string>>({})
  const [isLoadingAttachments, setIsLoadingAttachments] = useState(false)
  const [viewerAttachment, setViewerAttachment] = useState<AttachmentMeta | null>(null)
  const [viewerVisible, setViewerVisible] = useState(false)
  const [sheetWidth, setSheetWidth] = useState(0)

  // Track mounted state so a late reload doesn't set state after unmount
  const isMountedRef = useRef(true)
  // Where to go once the sheet has finished closing.
  const routeAfterCloseRef = useRef<string | null>(null)
  // Anchor for bounty_claim_submitted's seconds_from_view_to_submit — this
  // modal only mounts while the user is looking at the detail view, so its
  // own mount time is a direct proxy for "when they started viewing."
  const viewedAtRef = useRef(Date.now())

  // bounty_viewed fires exactly once per modal open (guarded by this ref,
  // since Effect A below can re-run if the parent re-renders with a new
  // `bounty` object literal while the modal stays open). Fired with whatever
  // data is available once the detail-fetch (if any) has settled, so
  // category/created_at are populated when the initial payload lacked them.
  const viewFiredRef = useRef(false)
  const fireBountyViewed = (b: typeof initialBounty & { category?: string; created_at?: string }) => {
    if (viewFiredRef.current) return
    viewFiredRef.current = true
    const posterIdForView = b.poster_id || b.user_id
    const secondsSincePosted = b.created_at
      ? Math.max(0, Math.round((Date.now() - new Date(b.created_at).getTime()) / 1000))
      : undefined
    analyticsService.trackEvent('bounty_viewed', {
      bounty_id: String(b.id),
      is_own_bounty: currentUserId != null && posterIdForView != null && String(currentUserId) === String(posterIdForView),
      amount: typeof b.price === 'number' ? b.price : undefined,
      is_for_honor: Boolean(b.is_for_honor),
      category: b.category,
      distance_miles: b.distance ?? undefined,
      seconds_since_posted: secondsSincePosted,
      surface: 'modal',
      position_in_list: b.position_in_list,
      ranking_variant: b.ranking_variant,
      rank_score: b.rank_score,
    })
  }

  useEffect(() => {
    // Resolution priority: bounty.username -> normalizedPoster.username -> blank while looking -> 'Anonymous'
    // Never fall back to the current user's profile
    if (bounty.username) {
      setDisplayUsername(bounty.username)
      return
    }

    if (normalizedPoster?.username) {
      setDisplayUsername(normalizedPoster.username)
      return
    }

    // Show 'Anonymous' if we're done loading and still no username
    if (!profileLoading) {
      setDisplayUsername('Anonymous')
    } else {
      setDisplayUsername('')
    }
  }, [bounty.username, normalizedPoster?.username, profileLoading, bounty.user_id, normalizedPoster])

  // Separate effects: 1) fetch/merge full bounty when initial payload is lightweight
  // 2) parse attachments from the currently-active bounty (detailBounty || initialBounty)

  // Effect A: fetch full bounty details when initial payload lacks optional fields
  useEffect(() => {
    let mounted = true

    // `timeline` is intentionally not part of this check: the post flow always
    // writes '', so testing it would force a refetch for every bounty.
    const shouldFetchDetail = !!initialBounty?.id && (
      !initialBounty?.schedule_type || !initialBounty?.skills_required || !initialBounty?.location || (!initialBounty?.attachments && !initialBounty?.attachments_json)
    )

    if (!shouldFetchDetail) {
      fireBountyViewed(initialBounty)
      return () => { mounted = false }
    }

      ; (async () => {
        if (!mounted) return
        setIsLoadingAttachments(true)
        try {
          const full = await bountyService.getById(initialBounty.id)
          if (mounted && full) {
            const merged = withServerRow(initialBounty, full)
            setDetailBounty(merged)
            fireBountyViewed(merged)
          } else if (mounted) {
            fireBountyViewed(initialBounty)
          }
        } catch (e) {
          console.error('Failed to fetch bounty details for modal:', e)
          if (mounted) fireBountyViewed(initialBounty)
        } finally {
          if (mounted) setIsLoadingAttachments(false)
        }
      })()

    return () => { mounted = false }
    // Once per bounty: the card passes a new object every render, and later
    // changes arrive below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialBounty.id])

  // The poster may change the job while someone is reading it or writing an
  // offer. Only the newest read may land; a failed one keeps what is shown.
  const rereadSeqRef = useRef(0)
  useRealtimeRefresh({
    topic: `bounty-detail:${initialBounty.id}`,
    enabled: !!initialBounty.id,
    watch: [{ table: 'bounties', filter: `id=eq.${initialBounty.id}` }],
    onChange: () => {
      const seq = ++rereadSeqRef.current
      bountyService
        .getById(initialBounty.id, { throwOnError: true })
        .then(full => {
          if (!full || !isMountedRef.current || seq !== rereadSeqRef.current) return
          setDetailBounty(prev => withServerRow(prev ?? initialBounty, full))
        })
        .catch(e => console.error('Failed to refresh bounty details:', e))
    },
  })

  // Effect B: parse attachments anytime the active bounty changes (detailBounty preferred)
  useEffect(() => {
    let mounted = true

    const active = detailBounty || initialBounty
    try {
      if (active?.attachments && (active as any).attachments.length > 0) {
        if (mounted) setActualAttachments((active as any).attachments)
        return
      }

      if (active?.attachments_json) {
        try {
          // Supabase may return jsonb columns already parsed as arrays/objects.
          // Handle string, array, and object cases defensively.
          let parsed: AttachmentMeta[] = []
          const raw = (active as any).attachments_json
          if (typeof raw === 'string') {
            parsed = JSON.parse(raw) as AttachmentMeta[]
          } else if (Array.isArray(raw)) {
            parsed = raw as AttachmentMeta[]
          } else if (raw && typeof raw === 'object') {
            // Could be an object that represents an array-like structure
            // but in practice Supabase will return an array for jsonb; treat as any
            parsed = raw as AttachmentMeta[]
          }

          if (mounted) setActualAttachments(parsed || [])
          return
        } catch (err) {
          console.error('Error parsing attachments_json from active bounty:', err)
        }
      }

      if (mounted) setActualAttachments([])
    } catch (error) {
      console.error('Error loading attachments for active bounty:', error)
      if (mounted) setActualAttachments([])
    }

    return () => { mounted = false }
  }, [detailBounty, initialBounty])

  useEffect(() => {
    let mounted = true

    const resolveCachedImages = async () => {
      const resolved = await Promise.all(actualAttachments.map(async attachment => {
        const uri = attachment.remoteUri || attachment.uri
        if (!uri?.startsWith('attachment-cache-')) return null

        const cachedUri = await storageService.getFromAsyncStorage(uri)
        return cachedUri ? [attachment.id, cachedUri] as const : null
      }))

      if (mounted) {
        setCachedImageUris(Object.fromEntries(resolved.filter((entry): entry is readonly [string, string] => entry !== null)))
      }
    }

    void resolveCachedImages()
    return () => { mounted = false }
  }, [actualAttachments])

  useEffect(() => {
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const postedAgo = formatPostedAgo(bounty.created_at)
  const isOwnBounty = currentUserId != null && posterId != null && String(currentUserId) === String(posterId)
  // The take-home names the poster ("When Lee says the job is done") and
  // depends on how the job pays out, so the sentence waits for both reads:
  // the poster's profile, and the detail fetch when the payload lacked the
  // payment version. The rows themselves need only the amount.
  const posterNameForCopy = bounty.username || normalizedPoster?.username || null
  const takeHomeReady =
    (!!bounty.username || !profileLoading) &&
    !(bounty.payment_architecture_version == null && isLoadingAttachments)
  const takeHome = isOwnBounty
    ? null
    : describeTakeHome({
        amount: bounty.price,
        isForHonor: bounty.is_for_honor,
        posterName: posterNameForCopy,
        releasesToWallet: releasesToBountyWallet(bounty),
      })
  const toldEitherWay = offerToldEitherWay(posterNameForCopy)

  // Empty/whitespace-only descriptions hide the whole section (header included)
  // rather than rendering a bare "Description" heading over nothing.
  const description = bounty.description?.trim() || ""

  // Timing, shown beside the place.
  const scheduleSummary = describeJobWhen(bounty)

  const imageAttachments = actualAttachments.filter(a =>
    !!(a.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp)$/i.test(a.name))
  )
  const otherAttachments = actualAttachments.filter(a =>
    !(a.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp)$/i.test(a.name))
  )

  // Handle Share button
  const handleShare = async () => {
    await shareBounty({
      id: bounty.id,
      title: bounty.title,
      amount: bounty.price,
      isForHonor: bounty.is_for_honor,
      description: bounty.description,
      location: bounty.location,
      posterName: bounty.username ? `@${bounty.username}` : undefined,
    });
  };

  // Handle Report button
  const handleReport = () => {
    setShowReportModal(true);
  };

  // Handle attachment open — show in-app AttachmentViewerModal
  const handleAttachmentOpen = async (attachment: AttachmentMeta) => {
    triggerHaptic('light') // Light haptic for attachment tap
    try {
      let uri = attachment.remoteUri || attachment.uri;
      if (!uri) {
        Alert.alert("Something went wrong", 'Attachment not available');
        return;
      }

      // If storageService saved a cache key (fallback to AsyncStorage), resolve it
      try {
        if (typeof uri === 'string' && uri.startsWith('attachment-cache-')) {
          const resolved = await storageService.getFromAsyncStorage(uri)
          if (resolved) uri = resolved
        }
      } catch (e) {
        // ignore resolution errors and continue with original uri
        console.error('Failed to resolve cached attachment uri', e)
      }

      // Prepare an AttachmentMeta with resolved uri and open viewer
      const prepared: AttachmentMeta = { ...attachment, uri: uri }
      setViewerAttachment(prepared)
      setViewerVisible(true)
    } catch (error) {
      console.error('Error preparing attachment for viewer:', error)
      Alert.alert("Couldn't open attachment", "Please try again.")
    }
  };

  // Plays the shared close animation; the actual `onClose` (which tells the
  // parent to unmount this component) only fires once that animation has
  // finished, via AppModal's `onClosed` — see handleClose below.
  const handleClose = () => {
    setVisible(false)
  }

  const handleClosed = () => {
    onClose()
    if (routeAfterCloseRef.current) router.push(routeAfterCloseRef.current as never)
  }

  // Check if user has already applied
  useEffect(() => {
    const checkApplicationStatus = async () => {
      if (!currentUserId || !bounty.id) return

      try {
        // throwOnError: a failed lookup leaves the last known state alone
        // instead of reading as "hasn't applied".
        const requests = await bountyRequestService.getAll({
          bountyId: bounty.id,
          userId: currentUserId,
          throwOnError: true,
        })
        setHasApplied(requests.length > 0)
        setRequestStatus(requests[0]?.status ?? null)
      } catch (error) {
        console.error('Error checking application status:', error)
      }
    }

    checkApplicationStatus()
  }, [bounty.id, currentUserId])

  // Handle apply for bounty
  // Single-flight: `isApplying` is state and disables Apply a render late; a
  // double tap must not send the application twice.
  const handleApplyForBounty = useSingleFlightCallback(async (confirmed = false) => {
    triggerHaptic('medium') // Medium haptic for apply action

    const claimFailed = (
      reason: 'validation' | 'network' | 'not_eligible' | 'already_claimed',
      errorCode?: string | null
    ) => {
      analyticsService.trackEvent('application_failed', {
        role: 'hunter',
        bounty_id: String(bounty.id),
        reason,
        ...(errorCode ? { error_code: errorCode } : {}),
        is_onboarding_demo: false,
      })
    }

    // A new email account confirms its address with a code first
    // (lib/services/email-code-gate); then they tap to offer again.
    if (needsEmailCode) {
      claimFailed('not_eligible')
      openEmailCodeSheet()
      return
    }

    // Email verification gate: Block applying if email is not verified
    if (!isEmailVerified) {
      claimFailed('not_eligible')
      // Offer the fix in place, as the job page does (#1168): an OK-only alert
      // left the helper with no way to get another link from here.
      const email = session?.user?.email
      Alert.alert(
        OFFER_COPY.verifyEmailTitle,
        OFFER_COPY.verifyEmailBody,
        email
          ? [
              { text: OFFER_COPY.notNow, style: 'cancel' },
              {
                text: OFFER_COPY.resendEmail,
                onPress: async () => {
                  // Alert buttons can't be disabled; drop repeat taps while a send runs.
                  if (resendInFlightRef.current) return
                  resendInFlightRef.current = true
                  try {
                    const result = await resendVerification(email)
                    Alert.alert(
                      result.success ? OFFER_COPY.resendSentTitle : OFFER_COPY.resendFailTitle,
                      result.success ? OFFER_COPY.resendSentBody(email) : result.message || OFFER_COPY.resendFailBody
                    )
                  } catch {
                    Alert.alert(OFFER_COPY.resendFailTitle, OFFER_COPY.resendOfflineBody)
                  } finally {
                    resendInFlightRef.current = false
                  }
                },
              },
            ]
          : [{ text: OFFER_COPY.ok, style: 'default' }]
      )
      return
    }

    if (!currentUserId || !bounty.id) {
      claimFailed('validation')
      Alert.alert(OFFER_COPY.genericFailTitle, OFFER_COPY.genericFailBody)
      return
    }

    // Check if user is trying to apply to their own bounty
    if (posterId === currentUserId) {
      claimFailed('not_eligible')
      Alert.alert(OFFER_COPY.ownJobTitle, OFFER_COPY.ownJobBody)
      return
    }

    // Check if bounty is already taken
    if (bounty.status === 'in_progress' || bounty.status === 'completed') {
      claimFailed('already_claimed')
      Alert.alert(OFFER_COPY.takenTitle, OFFER_COPY.takenBody)
      return
    }

    // Too long, or contact details before hiring (#1078): the reason is
    // already showing under the box, and the text stays for them to fix.
    if (!messageCheck.ok) {
      claimFailed('validation')
      return
    }

    // $150+: a short "why you?" note blocks the send, with the reason under
    // the box, the same as the job page's sheet (#1168).
    if (pitchTooShort) {
      setPitchTried(true)
      claimFailed('validation')
      analyticsService.trackEvent('pitch_blocked', {
        bounty_id: String(bounty.id),
        amount: typeof bounty.price === 'number' ? bounty.price : undefined,
        pitch_length: pitchLength,
        source: 'modal',
      })
      return
    }

    if (!confirmed) {
      // The ZIP prompt (if needed) comes first, so the saved point is on the
      // profile before the insert measures distance from it.
      //
      // A nearby or online job then sends: "Send offer" in the offer step was
      // the confirmation. That has to continue in this call, because a second
      // handleApplyForBounty while this one runs is dropped as a double tap.
      // After the ZIP prompt this call has ended, so there it starts a new one.
      let inThisCall = true
      let sendNow = false
      setIsApplying(true)
      await applyLocationGate.run({ bountyId: String(bounty.id), workType: bounty.work_type }, () => {
        // In person and over 50 miles away: ask once whether they can get
        // there. Nothing is blocked.
        const farMiles = farOfferMiles(bounty.work_type, bounty.distance)
        if (farMiles != null) {
          Alert.alert(
            OFFER_COPY.farConfirmTitle,
            `${OFFER_COPY.farConfirmBody(farMiles)}\n\n${trustSafetyStrings.beforeAcceptance}`,
            [
              { text: OFFER_COPY.cancel, style: 'cancel' },
              { text: OFFER_COPY.confirmSend, onPress: () => handleApplyForBounty(true) },
            ]
          )
        } else if (inThisCall) {
          sendNow = true
        } else {
          void handleApplyForBounty(true)
        }
      })
      inThisCall = false
      if (!sendNow) {
        setIsApplying(false)
        return
      }
    }

    setIsApplying(true)
    try {
      const result = await bountyRequestService.create({
        bounty_id: bounty.id,
        hunter_id: currentUserId,
        status: 'pending',
        poster_id: posterId,
        message: applicationMessage.trim() || null,
      } as any)

      // Handle structured result from service
      if (result && (result as any).success) {
        const applicationId =
          (result as any)?.request?.id != null ? String((result as any).request.id) : undefined
        analyticsService.trackEvent('application_submitted', {
          role: 'hunter',
          bounty_id: String(bounty.id),
          application_id: applicationId,
          amount: typeof bounty.price === 'number' ? bounty.price : undefined,
          is_for_honor: Boolean(bounty.is_for_honor),
          source: 'modal',
          is_onboarding_demo: false,
          seconds_from_view_to_submit: Math.max(0, Math.round((Date.now() - viewedAtRef.current) / 1000)),
          had_message: applicationMessage.trim().length > 0,
          attachment_count: 0,
        })
        // Hunter-activation milestone — first application submitted on this
        // device (see lib/analytics/lifecycle.ts).
        void markHunterActivated(currentUserId, {
          bounty_id: String(bounty.id),
          application_id: applicationId,
        })
        setHasApplied(true)
        setRequestStatus((result as any).request?.status ?? 'pending')
        setIsApplying(false)

        // Close the sheet, then open the offer, which says "Offer sent". An
        // "Offer sent" alert over the still-open sheet on Android could leave
        // the helper on a blank screen when they tapped through.
        routeAfterCloseRef.current = `/in-progress/${bounty.id}/hunter?sent=offer`
        handleClose()
        return
      }

      // If we reach here, the create returned a failure result or null
      setIsApplying(false)
      handleApplyFailure(
        (result && (result as any).error) || 'Failed to submit application. Please try again.',
        (result as any)?.code
      )
    } catch (error) {
      console.error('Error applying for bounty:', error)
      setIsApplying(false)
      handleApplyFailure(error)
    }

    /**
     * A refused offer gets the server's reason; only a dropped connection,
     * where the offer may or may not have been saved, asks the hunter to
     * check. Telling someone whose offer was refused that it "may have gone
     * through" sent them round Check, "didn't go through", Retry, forever.
     */
    function handleApplyFailure(error: unknown, code?: string | null) {
      if (isEmailCodeRequiredError(error)) {
        claimFailed('not_eligible', code)
        openEmailCodeSheet()
        return
      }
      const failure = classifyApplyFailure(error, code)
      const text = typeof error === 'string' ? error : (error as { message?: string } | null)?.message ?? ''
      claimFailed(
        failure.kind === 'unconfirmed'
          ? 'network'
          : failure.kind === 'id_required' || /banned|suspended/i.test(text)
            ? 'not_eligible'
            : 'validation',
        code
      )
      if (failure.kind === 'id_required') {
        setShowIdRequirementModal(true)
        return
      }
      if (failure.kind === 'message') {
        setMessageServerError(failure.message)
        return
      }
      if (failure.kind === 'unconfirmed') {
        Alert.alert(
          OFFER_COPY.networkTitle,
          OFFER_COPY.networkBody,
          [
            { text: OFFER_COPY.check, onPress: () => void checkForOffer() },
            { text: OFFER_COPY.retry, onPress: () => handleApplyForBounty() },
            { text: OFFER_COPY.ok, style: 'cancel' }
          ],
          { cancelable: true }
        )
        return
      }
      Alert.alert(failure.title, failure.message)
      // The bounty closed under the hunter (or their earlier offer was turned
      // down): reload it, so the button reflects what can still be done.
      if (failure.kind === 'closed') void reloadAfterConflict()
    }

    /** "Check" after an unconfirmed send: was the offer saved? */
    async function checkForOffer() {
      if (!currentUserId) return
      try {
        setIsApplying(true)
        // throwOnError: a check that couldn't run must not report "it didn't
        // go through" and invite a second send.
        const requests = await bountyRequestService.getAll({
          bountyId: bounty.id,
          userId: currentUserId,
          throwOnError: true,
        })
        setIsApplying(false)
        // Only a live offer is the one just sent; an earlier one that was
        // turned down is not.
        const offer = requests.find((r) => r.status === 'pending' || r.status === 'accepted')
        if (offer) {
          setHasApplied(true)
          setRequestStatus(offer.status)
          const latestBounty = await bountyService.getById(bounty.id)
          if (latestBounty) setDetailBounty(withServerRow(bounty, latestBounty))
          Alert.alert(OFFER_COPY.foundTitle, getApplicationSafetyMessage({
            bounty: latestBounty ?? bounty,
            viewerId: currentUserId,
            requestStatus: offer.status,
          }), [
            { text: OFFER_COPY.ok, onPress: () => { routeAfterCloseRef.current = `/in-progress/${bounty.id}/hunter`; handleClose() } }
          ])
        } else {
          Alert.alert(OFFER_COPY.notFoundTitle, OFFER_COPY.notFoundBody, [
            { text: OFFER_COPY.retry, onPress: () => handleApplyForBounty() },
            { text: OFFER_COPY.cancel },
          ])
        }
      } catch (checkErr) {
        setIsApplying(false)
        console.error('Error checking application existence:', checkErr)
        Alert.alert(OFFER_COPY.checkFailTitle, OFFER_COPY.checkFailBody)
      }
    }

    async function reloadAfterConflict() {
      try {
        const [latestBounty, requests] = await Promise.all([
          bountyService.getById(bounty.id, { throwOnError: true }),
          currentUserId
            ? bountyRequestService.getAll({ bountyId: bounty.id, userId: currentUserId, throwOnError: true })
            : Promise.resolve([]),
        ])
        if (!isMountedRef.current) return
        if (latestBounty) setDetailBounty(withServerRow(bounty, latestBounty))
        if (requests.length > 0) {
          setHasApplied(true)
          setRequestStatus(requests[0].status ?? null)
        }
      } catch (reloadErr) {
        // The alert already said what happened; the button stays as it was.
        console.error('Failed to reload bounty after an offer conflict:', reloadErr)
      }
    }
  })

  // The first tap. Anything that would refuse the offer outright says so now,
  // from handleApplyForBounty's own checks, before a note gets written.
  const handleOfferPress = () => {
    analyticsService.trackEvent('application_started', {
      role: 'hunter',
      bounty_id: String(bounty.id),
      amount: typeof bounty.price === 'number' ? bounty.price : undefined,
      is_for_honor: Boolean(bounty.is_for_honor),
      source: 'modal',
      is_onboarding_demo: false,
    })
    const refused =
      !isEmailVerified || needsEmailCode || !currentUserId || !bounty.id ||
      bounty.status === 'in_progress' || bounty.status === 'completed'
    if (refused) {
      void handleApplyForBounty()
      return
    }
    triggerHaptic('light')
    setComposing(true)
  }

  // Back button and backdrop: out of the offer step first, then the sheet.
  const stepOpen = composing && !hasApplied
  const handleRequestClose = () => {
    if (!stepOpen) handleClose()
    else if (!isApplying) setComposing(false)
  }

  // The poster, and a helper who has been chosen, have a page for this job.
  const accepted = requestStatus === 'accepted'
  const jobRoute = isOwnBounty ? `/postings/${bounty.id}` : accepted ? `/in-progress/${bounty.id}/hunter` : null
  const handleGoToJob = () => {
    routeAfterCloseRef.current = jobRoute
    handleClose()
  }
  // The poster's own bounty: Edit opens the job page with its editor (which
  // decides between the full editor, "Add details" and why it's locked).
  const handleEditOwn = () => {
    trackBountyEditEntry(bounty.id, 'detail_sheet')
    routeAfterCloseRef.current = `/postings/${bounty.id}?openEdit=true`
    handleClose()
  }

  const { height, fontScale = 1 } = Dimensions.get('window')
  const shortWindow = height < SHORT_WINDOW

  // The sheet has a set height, with the action pinned under the scroll area.
  // AppModal lifts it by the keyboard; it gives up the same height here, so its
  // top stays on screen and the note stays above the keyboard. Android's
  // overlap is measured from the sheet itself, so there it pads the inside.
  const { height: keyboardHeight } = useKeyboardInset()
  const { inset: androidKeyboard, remeasure } = useAndroidKeyboardOverlap(sheetRef)
  const topGap = insets.top + (keyboardHeight > 0 || shortWindow ? SHEET_TOP_GAP_TIGHT : SHEET_TOP_GAP)
  const sheetHeight = Math.min(SHEET_MAX_HEIGHT, Math.max(0, height - keyboardHeight - topGap))
  const bottomInset = keyboardHeight > 0 ? 12 : Math.max(insets.bottom, 16)

  // At large text, words under the button would crowd out the job (200% text,
  // staging 195x422). There the safety line scrolls with the job instead, and
  // only the button stays pinned.
  const notesInline =
    fontScale >= NOTES_SCROLL_FONT_SCALE || Math.min(height * 0.9, 760) < NOTES_SCROLL_CARD_UNDER

  const hasPhotos = imageAttachments.length > 0
  const photoHeight = height < 700 ? 136 : 200

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    // Added up from heights rather than read from onLayout's y: on the web that
    // isn't reported again when a photo above pushes the title down.
    const titleBottom =
      (hasPhotos ? photoHeight : HEADER_HEIGHT) + (hasApplied ? statusHeightRef.current : 0) + titleEndRef.current
    const hidden = e.nativeEvent.contentOffset.y > titleBottom - HEADER_HEIGHT
    setTitleHidden(prev => (prev === hidden ? prev : hidden))
  }

  const online = bounty.work_type === 'online'
  const whereText = online ? 'Online' : bounty.distance === null ? 'Location TBD' : `${bounty.distance} mi away`
  const offerSent = hasApplied && !jobRoute
  const safetyLine = !isOwnBounty && !hasApplied && (
    <Text
      style={notesInline ? [d.strong, styles.inlineSafety] : [d.meta, styles.footerSafety]}
      testID="detail-offer-notes"
    >
      {OFFER_COPY.dontStartYet}
    </Text>
  )

  const details: DetailRow[] = []
  if (bounty.is_time_sensitive && bounty.deadline) {
    details.push({ label: 'Deadline', value: bounty.deadline, urgent: true })
  }
  if (locationText && !online) {
    details.push({
      label: 'Location',
      value: locationText,
      // Only the poster and the chosen helper can read the street address.
      note: isLocationParticipant ? undefined : 'The street address is private until you’re chosen.',
    })
  }
  if (bounty.skills_required) details.push({ label: 'Skills', value: bounty.skills_required })
  const category = formatCategoryLabel(bounty.category)
  if (category) details.push({ label: 'Category', value: category })
  if (postedAgo) details.push({ label: 'Posted', value: postedAgo })

  const reward = (
    <RewardSummary
      amount={bounty.price}
      isForHonor={!!bounty.is_for_honor}
      takeHome={takeHome}
      showHowPaid={takeHomeReady}
    />
  )

  return (
    <AppModal
      visible={visible}
      onRequestClose={handleRequestClose}
      onClosed={handleClosed}
      variant="sheet"
      origin={origin}
    >
      <LiveScope>
        <View
          ref={sheetRef}
          onLayout={e => {
            setSheetWidth(e.nativeEvent.layout.width)
            remeasure()
          }}
          style={[styles.sheet, { height: sheetHeight }]}
          testID="detail-sheet"
        >
          <Animated.View style={[styles.sheetInner, { paddingBottom: androidKeyboard }]}>
            <DetailHeader
              overPhoto={hasPhotos}
              title={titleHidden ? bounty.title : null}
              onClose={handleClose}
              onShare={handleShare}
              onReport={handleReport}
            />

            <ScrollView
              testID="detail-scroll"
              style={styles.scroll}
              contentContainerStyle={{ paddingTop: hasPhotos ? 0 : HEADER_HEIGHT }}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
              onScroll={handleScroll}
              scrollEventThrottle={16}
            >
              <PhotoCarousel
                photos={imageAttachments}
                width={sheetWidth}
                height={photoHeight}
                uriFor={photo => cachedImageUris[photo.id] || photo.remoteUri || photo.uri}
                onOpen={handleAttachmentOpen}
              />

              {hasApplied && (
                <View
                  style={[styles.status, { backgroundColor: accepted ? theme.primaryTint : theme.surfaceSecondary }]}
                  onLayout={e => {
                    statusHeightRef.current = e.nativeEvent.layout.height
                  }}
                  accessibilityLiveRegion="polite"
                  testID="detail-offer-status"
                >
                  <MaterialIcons name="gps-fixed" size={22} color={theme.primaryLight} />
                  <View style={d.flex}>
                    <Text style={d.strong}>{accepted ? OFFER_COPY.chosen : OFFER_COPY.offerSent}</Text>
                    <Text style={[d.meta, { color: theme.text }]}>
                      {getApplicationSafetyMessage({ bounty, viewerId: currentUserId, requestStatus })}
                    </Text>
                  </View>
                </View>
              )}

              <View style={styles.content}>
                {/* On a very short window the pay leads, or a long title hides it. */}
                {shortWindow && reward}
                <View
                  style={shortWindow && styles.titleAfterReward}
                  onLayout={e => {
                    const { y, height: titleHeight } = e.nativeEvent.layout
                    titleEndRef.current = y + titleHeight
                  }}
                >
                  <LiveText style={d.title} accessibilityRole="header">{bounty.title}</LiveText>
                </View>
                {!shortWindow && reward}

                <View style={[d.row, styles.whereWhen]}>
                  <MaterialIcons name={online ? 'wifi' : 'place'} size={19} color={theme.textSecondary} />
                  <LiveText style={d.strong}>{whereText}</LiveText>
                  {!!scheduleSummary && (
                    <LiveText style={[d.body, styles.when]}>{`· ${scheduleSummary}`}</LiveText>
                  )}
                </View>

                {/* Who posted it and whether the money is held. Not shown to the
                    poster on their own job. */}
                {!isOwnBounty && (
                  <PosterAndFunding
                    bountyId={bounty.id}
                    posterId={posterId ? String(posterId) : null}
                    poster={normalizedPoster}
                    loading={profileLoading}
                    name={displayUsername}
                    avatarUrl={bounty.poster_avatar || normalizedPoster?.avatar}
                    onOpenProfile={() => {
                      if (posterId) router.push(`/profile/${posterId}`)
                    }}
                  />
                )}

                {notesInline && safetyLine}

                {!!description && <LiveText style={[d.body, styles.description]}>{description}</LiveText>}

                <DetailRows rows={details} />
                <BountyRequirementsSummary value={bounty.requirements_payload} />

                {isLoadingAttachments ? (
                  <InlineLoader label="Loading attachments…" />
                ) : (
                  <FileRows files={otherAttachments} onOpen={handleAttachmentOpen} />
                )}
              </View>
            </ScrollView>

            {/* Pinned action */}
            <View style={[styles.footer, { paddingBottom: bottomInset }]}>
              <View style={styles.actionRow}>
                {isOwnBounty && (
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={EDIT_BOUNTY_COPY.label(bounty.title)}
                    style={styles.editAction}
                    onPress={handleEditOwn}
                    testID="detail-edit-own"
                  >
                    <MaterialIcons name="edit" size={20} color={theme.primaryLight} />
                    <Text style={styles.editActionText} maxFontSizeMultiplier={1.6}>
                      {EDIT_BOUNTY_COPY.edit}
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityState={{ disabled: offerSent }}
                  style={[styles.action, styles.actionGrow, offerSent && styles.actionSent]}
                  onPress={jobRoute ? handleGoToJob : handleOfferPress}
                  disabled={offerSent}
                >
                  {offerSent && <MaterialIcons name="check" size={20} color={theme.primaryLight} />}
                  <Text style={[styles.actionText, offerSent && { color: theme.primaryLight }]} maxFontSizeMultiplier={1.6}>
                    {jobRoute ? OFFER_COPY.goToYourJob : offerSent ? OFFER_COPY.offerSent : OFFER_COPY.offer}
                  </Text>
                </TouchableOpacity>
              </View>
              {!notesInline && safetyLine}
            </View>

            <OfferStep
              visible={stepOpen}
              summary={[feedTakeHome(bounty.price, bounty.is_for_honor), bounty.title].filter(Boolean).join(' · ')}
              posterName={firstName(posterNameForCopy)}
              message={applicationMessage}
              onChangeMessage={text => {
                setApplicationMessage(text)
                if (messageServerError) setMessageServerError(null)
              }}
              error={messageError ?? pitchError}
              required={
                pitchRequired
                  ? { min: PITCH_REQUIRED_MIN_LENGTH, length: pitchLength, prompt: getPitchPrompt(bounty.category) }
                  : null
              }
              toldEitherWay={takeHomeReady ? toldEitherWay : null}
              sending={isApplying}
              bottomInset={bottomInset}
              onClose={handleRequestClose}
              onSend={() => handleApplyForBounty()}
            />
          </Animated.View>
        </View>

        {/* Attachment viewer (in-app) */}
      <AttachmentViewerModal
        visible={viewerVisible}
        attachment={viewerAttachment ? {
          id: viewerAttachment.id,
          name: viewerAttachment.name,
          uri: viewerAttachment.uri,
          // `AttachmentMeta` includes an optional `mimeType`, so no cast is necessary
          mimeType: viewerAttachment.mimeType,
          size: viewerAttachment.size,
          remoteUri: viewerAttachment.remoteUri,
        } : null}
        onClose={() => {
          setViewerVisible(false)
          setViewerAttachment(null)
        }}
      />

      {/* Report Modal */}
      <ReportModal
        visible={showReportModal}
        onClose={() => setShowReportModal(false)}
        contentType="bounty"
        contentId={String(bounty.id)}
        contentTitle={bounty.title}
      />

      {currentUserId && (
        <ZipLocationModal
          visible={applyLocationGate.visible}
          userId={currentUserId}
          onCancel={applyLocationGate.onCancel}
          onSaved={applyLocationGate.onSaved}
        />
      )}

      <IdRequirementModal
        visible={showIdRequirementModal}
        onCancel={() => setShowIdRequirementModal(false)}
        onVerify={() => {
          analyticsService.trackEvent('verification_started_from_requirement', {
            trustTier: (bounty as { trust_tier?: string }).trust_tier || 'standard',
            requiresIdVerified: true,
            bountyId: String(bounty.id),
          })
          setShowIdRequirementModal(false)
          markTrustContentSurface('bounty_detail')
          routeAfterCloseRef.current = '/verification/onboarding-explainer'
          handleClose()
        }}
      />
      </LiveScope>
    </AppModal>
  )
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    sheet: {
      width: '100%',
      maxWidth: 560,
      alignSelf: 'center',
      backgroundColor: theme.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      overflow: 'hidden',
    },
    sheetInner: { flex: 1 },
    scroll: { flex: 1 },
    status: { flexDirection: 'row', gap: 12, paddingVertical: 14, paddingHorizontal: SHEET_PADDING },
    content: { paddingTop: 14, paddingBottom: 24, paddingHorizontal: SHEET_PADDING },
    titleAfterReward: { marginTop: 8 },
    whereWhen: { flexWrap: 'wrap', columnGap: 6, marginTop: 10 },
    when: { color: theme.textSecondary, flexShrink: 1 },
    inlineSafety: { marginTop: 14 },
    description: { marginTop: 14 },
    footer: {
      paddingTop: 12,
      paddingHorizontal: SHEET_PADDING,
      backgroundColor: theme.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    footerSafety: { marginTop: 8, textAlign: 'center' },
    action: {
      flexDirection: 'row',
      gap: 8,
      minHeight: 50,
      paddingVertical: 8,
      paddingHorizontal: 12,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.primary,
    },
    actionRow: { flexDirection: 'row', gap: 10 },
    actionGrow: { flex: 1 },
    editAction: {
      flexDirection: 'row',
      gap: 6,
      minHeight: 50,
      paddingHorizontal: 16,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1.5,
      borderColor: theme.primaryLight,
      backgroundColor: theme.surface,
    },
    editActionText: { fontSize: 17, fontWeight: '700', color: theme.primaryLight },
    actionSent: { backgroundColor: theme.primaryTint },
    actionText: { flexShrink: 1, fontSize: 17, fontWeight: '700', textAlign: 'center', color: theme.onPrimary },
  });
}
