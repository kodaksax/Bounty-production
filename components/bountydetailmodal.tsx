import MaterialIcons from "@expo/vector-icons/MaterialIcons"
import { BountyRequirementsSummary } from './bounty-requirements-summary'
import { Avatar, AvatarFallback, AvatarImage } from "components/ui/avatar"
import { BrandingLogo } from "components/ui/branding-logo"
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
  Dimensions,
  Image,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from "react-native"
import { useAuthContext } from "../hooks/use-auth-context"
import { useNormalizedProfile } from '../hooks/useNormalizedProfile'
import { formatExactAddress, useBountyExactLocation } from '../hooks/useBountyExactLocation'
import { formatPublicLocation } from '../lib/utils/public-location'
import { useHapticFeedback } from '../lib/haptic-feedback'
import { bountyRequestService } from "../lib/services/bounty-request-service"
import { bountyService } from '../lib/services/bounty-service'
import { markHunterActivated } from '../lib/analytics/lifecycle'
import { analyticsService } from '../lib/services/analytics-service'
import type { AttachmentMeta, Bounty } from '../lib/services/database.types'
import { storageService } from '../lib/services/storage-service'
import type { BountyScheduleType, Message } from '../lib/types'
import { AttachmentViewerModal } from './attachment-viewer-modal'
import { BountyTrustSignals } from './bounty-trust-signals'
import { ReportModal } from "./ReportModal"
import { ZipLocationModal } from './zip-location-modal'
import { IdRequirementModal } from './id-requirement-modal'
import { markTrustContentSurface } from '../lib/analytics/trust-content'
import { classifyApplyFailure } from '../lib/utils/apply-failure'
import { useApplyLocationGate } from '../hooks/useApplyLocationGate'
import { useMarkBountyDetailOpen } from '../hooks/useOpenBountyDetail'
import { useRealtimeRefresh } from '../hooks/useRealtimeRefresh'
import { AppModal, type ModalOrigin } from './ui/app-modal'
import { useKeyboardInset } from './ui/keyboard-avoiding'
import { LiveScope, LiveText } from './ui/live-motion'
import { BusyLabel, InlineLoader } from './ui/loading'
import { Skeleton, SkeletonLine } from './ui/skeleton'
import { TrustSafetyNotice } from './ui/trust-safety-notice'
import { trustSafetyStrings } from '../lib/strings/trust-safety'
import { getApplicationSafetyMessage } from '../lib/utils/bounty-lifecycle'
import { detectOffPlatformRisk } from '../lib/utils/off-platform-risk'
import {
  APPLICATION_MESSAGE_MAX_LENGTH,
  checkApplicationMessage,
  formatMessageCounter,
  messageLength,
} from '../lib/utils/application-message-rules'
import { withAlpha } from '../lib/utils';
import { useSingleFlightCallback } from 'hooks/useSingleFlight'
import { OFFER_COPY } from '../lib/strings/offer-copy'
import { getPitchPrompt, getPitchRequirement, PITCH_REQUIRED_MIN_LENGTH } from '../lib/utils/pitch-requirement'
import { resendVerification } from '../lib/services/auth-service'
import { farOfferMiles } from '../lib/utils/far-offer'
import { describeTakeHome, offerToldEitherWay } from '../lib/utils/hunter-stage-copy'
import { releasesToBountyWallet } from '../lib/utils/payment-architecture'
import { TakeHomeBox, ToldEitherWay } from './hunter/take-home-box'

// Breathing room kept between the card and the top of the keyboard.
const CARD_KEYBOARD_MARGIN = 24;
/** Text scale (system font size) at which the offer notes scroll with the job. */
const NOTES_SCROLL_FONT_SCALE = 1.5;
/** Card height below which they do too (the audit's 200% text: a 195x422 web viewport). */
const NOTES_SCROLL_CARD_UNDER = 520;

// Type for detail rows in Additional Details section
interface DetailRow {
  icon: 'schedule' | 'build' | 'place' | 'access-time';
  color: string;
  label: string;
  value: string;
  urgent?: boolean;
}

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
  const currentUserId = session?.user?.id ?? null
  const { triggerHaptic } = useHapticFeedback()
  const { theme } = useAppThemeContext()
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [messages, setMessages] = useState<Message[]>([])
  const [newMessage, setNewMessage] = useState("")
  const [visible, setVisible] = useState(true)
  const [isApplying, setIsApplying] = useState(false)
  const [hasApplied, setHasApplied] = useState(false)
  const [requestStatus, setRequestStatus] = useState<string | null>(null)
  const [showReportModal, setShowReportModal] = useState(false)
  // The poster requires ID verification and the server said this hunter
  // isn't verified: offer the fix rather than a dead-end alert.
  const [showIdRequirementModal, setShowIdRequirementModal] = useState(false)
  const [applicationMessage, setApplicationMessage] = useState('')
  // The server's reason the last send was refused for the message (#1078);
  // cleared as soon as they edit it.
  const [messageServerError, setMessageServerError] = useState<string | null>(null)
  const messageCheck = checkApplicationMessage(applicationMessage)
  const messageError = !messageCheck.ok ? messageCheck.message : messageServerError
  // SBA-02: ZIP before applying to in-person work with no saved location.
  const applyLocationGate = useApplyLocationGate(currentUserId)
  const messagesEndRef = useRef<ScrollView>(null)
  const modalRef = useRef<View>(null)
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
  // Shown once they tap Offer with a note that is too short, as on the job page.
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
  const imageScrollRef = useRef<ScrollView>(null)
  const [currentImageIndex, setCurrentImageIndex] = useState(0)
  const [carouselWidth, setCarouselWidth] = useState(0)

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
      // Debug: log when we can't resolve a username
      if (posterId) {
      }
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

  // Timing shown in Additional Details.
  const scheduleSummary = describeJobWhen(bounty)

  const imageAttachments = actualAttachments.filter(a =>
    !!(a.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp)$/i.test(a.name))
  )
  const otherAttachments = actualAttachments.filter(a =>
    !(a.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp)$/i.test(a.name))
  )

  const goToPrev = () => {
    const newIdx = Math.max(0, currentImageIndex - 1)
    if (carouselWidth > 0) imageScrollRef.current?.scrollTo({ x: newIdx * carouselWidth, animated: true })
    setCurrentImageIndex(newIdx)
  }

  const goToNext = () => {
    const newIdx = Math.min(imageAttachments.length - 1, currentImageIndex + 1)
    if (carouselWidth > 0) imageScrollRef.current?.scrollTo({ x: newIdx * carouselWidth, animated: true })
    setCurrentImageIndex(newIdx)
  }

  const handleCarouselScroll = (e: any) => {
    if (carouselWidth > 0) {
      const idx = Math.round(e.nativeEvent.contentOffset.x / carouselWidth)
      setCurrentImageIndex(idx)
    }
  }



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

    analyticsService.trackEvent('application_started', {
      role: 'hunter',
      bounty_id: String(bounty.id),
      amount: typeof bounty.price === 'number' ? bounty.price : undefined,
      is_for_honor: Boolean(bounty.is_for_honor),
      source: 'modal',
      is_onboarding_demo: false,
    })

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
      void applyLocationGate.run({ bountyId: String(bounty.id), workType: bounty.work_type }, () => {
        // In person and over 50 miles away: ask once whether they can get
        // there, in the dialog they already see. Nothing is blocked.
        const farMiles = farOfferMiles(bounty.work_type, bounty.distance)
        Alert.alert(
          farMiles != null ? OFFER_COPY.farConfirmTitle : OFFER_COPY.confirmTitle,
          farMiles != null
            ? `${OFFER_COPY.farConfirmBody(farMiles)}\n\n${trustSafetyStrings.beforeAcceptance}`
            : trustSafetyStrings.beforeAcceptance,
          [
            { text: OFFER_COPY.cancel, style: 'cancel' },
            { text: OFFER_COPY.confirmSend, onPress: () => handleApplyForBounty(true) },
          ]
        )
      })
      return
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

  const { width, height } = Dimensions.get('window')

  // The card is a fixed-height box with the apply composer pinned below the
  // scroll area. At its natural height the keyboard covers that composer, so
  // cap the card to what is left above the keyboard — the ScrollView gives up
  // the difference and the input stays on screen. AppModal re-centers the
  // shrunken card in the same keyboard curve.
  const { height: keyboardHeight } = useKeyboardInset()
  const cardHeight = Math.min(
    height * 0.9,
    760,
    Math.max(0, height - keyboardHeight - CARD_KEYBOARD_MARGIN)
  )
  // At large text the safety notice and message box alone filled the card
  // (200% text, staging 195x422), leaving no room for the job. There they
  // scroll with the job instead, and only the offer button stays pinned.
  // Decided from the window, not the keyboard-shrunk card, so the message box
  // never jumps while someone is typing in it.
  const { fontScale = 1 } = Dimensions.get('window')
  const notesInline =
    fontScale >= NOTES_SCROLL_FONT_SCALE || Math.min(height * 0.9, 760) < NOTES_SCROLL_CARD_UNDER
  const offerNotes = (
    <>
              {!isOwnBounty && (
                <TrustSafetyNotice message={hasApplied
                  ? getApplicationSafetyMessage({ bounty, viewerId: currentUserId, requestStatus })
                  : trustSafetyStrings.beforeAcceptance} />
              )}
              {!hasApplied && (
                <TextInput
                  style={styles.messageInput}
                  placeholder={pitchRequired ? getPitchPrompt(bounty.category) : OFFER_COPY.messagePlaceholder}
                  placeholderTextColor={theme.textDisabled}
                  value={applicationMessage}
                  onChangeText={(text) => {
                    setApplicationMessage(text)
                    if (messageServerError) setMessageServerError(null)
                  }}
                  multiline
                  numberOfLines={4}
                  scrollEnabled
                  textAlignVertical="top"
                  editable={!isApplying}
                  accessibilityHint={OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH)}
                  testID="offer-message-input"
                />
              )}
              {!hasApplied && (
                <View style={styles.messageMeta}>
                  <Text
                    style={[styles.messageRules, !!(messageError ?? pitchError) && styles.messageErrorText]}
                    testID="offer-message-error"
                  >
                    {messageError ??
                      pitchError ??
                      (pitchRequired
                        ? OFFER_COPY.pitchRequiredRule(PITCH_REQUIRED_MIN_LENGTH)
                        : OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH))}
                  </Text>
                  {pitchTooShort ? (
                    // Under a required note's minimum the counter counts toward it, as on the job page.
                    <Text
                      style={[styles.messageCounter, !!pitchError && styles.messageErrorText]}
                      accessibilityLabel={`${pitchLength} of at least ${PITCH_REQUIRED_MIN_LENGTH} characters`}
                      testID="offer-message-counter"
                    >
                      {`${pitchLength}/${PITCH_REQUIRED_MIN_LENGTH}`}
                    </Text>
                  ) : (
                    <Text
                      style={[
                        styles.messageCounter,
                        messageLength(applicationMessage.trim()) > APPLICATION_MESSAGE_MAX_LENGTH && styles.messageErrorText,
                      ]}
                      accessibilityLabel={`${messageLength(applicationMessage.trim())} of ${APPLICATION_MESSAGE_MAX_LENGTH} characters`}
                      testID="offer-message-counter"
                    >
                      {formatMessageCounter(messageLength(applicationMessage.trim()))}
                    </Text>
                  )}
                </View>
              )}
              {!hasApplied && !messageError && detectOffPlatformRisk(applicationMessage) && (
                <TrustSafetyNotice message={trustSafetyStrings.profile} urgent />
              )}
              {!hasApplied && !isOwnBounty && takeHomeReady && !!toldEitherWay && (
                <View style={styles.toldWrap}><ToldEitherWay text={toldEitherWay} /></View>
              )}
    </>
  )

  return (
    <AppModal
      visible={visible}
      onRequestClose={handleClose}
      onClosed={handleClosed}
      variant="dialog"
      origin={origin}
    >
      <LiveScope>
        {/* Shadow wrapper (no overflow) */}
        <View
          style={[
            styles.cardShadow,
            { width: width - 35, maxWidth: 560, height: cardHeight }
          ]}
        >
          {/* Rounded card (clips children) */}
          <View style={styles.card}>
            {/* Header - iPhone optimized */}
            <View style={styles.header}>
              <View style={styles.headerLeft}>
                <BrandingLogo size="medium" />
              </View>
              <View style={styles.headerActions}>
                <TouchableOpacity onPress={handleShare} style={styles.iconButton} accessibilityRole="button" accessibilityLabel="Share bounty">
                  <MaterialIcons name="share" size={20} color={theme.text} />
                </TouchableOpacity>
                <TouchableOpacity onPress={handleReport} style={styles.iconButton} accessibilityRole="button" accessibilityLabel="Report bounty">
                  <MaterialIcons name="report" size={20} color={theme.text} />
                </TouchableOpacity>
                <TouchableOpacity onPress={handleClose} style={styles.closeButton} accessibilityRole="button" accessibilityLabel="Close">
                  <MaterialIcons name="close" size={20} color={theme.text} />
                </TouchableOpacity>
              </View>
            </View>

            {/* Bounty Details - Scrollable content */}
            <ScrollView
              ref={messagesEndRef}
              testID="detail-scroll"
              style={styles.scrollContainer}
              contentContainerStyle={styles.scrollContent}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            >
              <View
                style={styles.bountyCard}
                onLayout={e => setCarouselWidth(e.nativeEvent.layout.width)}
              >
                {/* Image carousel — Airbnb style */}
                {imageAttachments.length > 0 && carouselWidth > 0 ? (
                  <View style={styles.imageCarousel}>
                    <ScrollView
                      ref={imageScrollRef}
                      horizontal
                      pagingEnabled
                      showsHorizontalScrollIndicator={false}
                      onMomentumScrollEnd={handleCarouselScroll}
                      scrollEventThrottle={16}
                    >
                      {imageAttachments.map(att => (
                        <TouchableOpacity accessibilityRole="button"
                          key={att.id}
                          activeOpacity={0.95}
                          onPress={() => handleAttachmentOpen(att)}
                          style={{ width: carouselWidth }}
                        >
                          <Image
                            source={{ uri: cachedImageUris[att.id] || att.remoteUri || att.uri }}
                            style={[styles.carouselImage, { width: carouselWidth }]}
                            resizeMode="cover"
                          />
                        </TouchableOpacity>
                      ))}
                    </ScrollView>
                    {currentImageIndex > 0 && (
                      <TouchableOpacity accessibilityLabel="Go back" accessibilityRole="button" style={[styles.carouselArrow, styles.carouselArrowLeft]} onPress={goToPrev}>
                        <MaterialIcons name="chevron-left" size={28} color="#fff" />
                      </TouchableOpacity>
                    )}
                    {currentImageIndex < imageAttachments.length - 1 && (
                      <TouchableOpacity accessibilityRole="button" style={[styles.carouselArrow, styles.carouselArrowRight]} onPress={goToNext}>
                        <MaterialIcons name="chevron-right" size={28} color="#fff" />
                      </TouchableOpacity>
                    )}
                    {imageAttachments.length > 1 && (
                      <View style={styles.carouselDots}>
                        {imageAttachments.map((_, idx) => (
                          <View key={idx} style={[styles.carouselDot, idx === currentImageIndex && styles.carouselDotActive]} />
                        ))}
                      </View>
                    )}
                  </View>
                ) : null}
                <View style={styles.cardContent}>
                  {/* User info - Clickable to navigate to profile */}
                  <TouchableOpacity accessibilityRole="button"
                    style={styles.userInfo}
                    onPress={() => {
                      if (posterId) {
                        router.push(`/profile/${posterId}`)
                      }
                    }}
                    // Disable when no poster ID (can't navigate) or while profile is loading (prevents duplicate taps)
                    disabled={!posterId || profileLoading}
                  >
                    {profileLoading ? (
                      <View style={styles.profileLoadingContainer}>
                        <Skeleton style={[styles.avatar, { borderRadius: 20 }]} />
                        <View>
                          <SkeletonLine lineHeight={20} width={120} />
                          <SkeletonLine lineHeight={16} width={84} />
                        </View>
                      </View>
                    ) : (
                      <>
                        <Avatar style={styles.avatar}>
                          <AvatarImage src={bounty.poster_avatar || normalizedPoster?.avatar || "/placeholder.svg?height=40&width=40"} alt={displayUsername} />
                          <AvatarFallback style={styles.avatarFallback}>
                            <Text style={styles.avatarText}>
                              {displayUsername.substring(0, 2).toUpperCase()}
                            </Text>
                          </AvatarFallback>
                        </Avatar>
                        <View style={styles.userTextInfo}>
                          <LiveText style={styles.username}>{displayUsername}</LiveText>
                          {/* Real age of the post. This line used to be a hard-coded
                              "Posted 2h ago" on every bounty, months-old ones included. */}
                          {!!postedAgo && <Text style={styles.postTime}>Posted {postedAgo}</Text>}
                        </View>
                        {posterId && (
                          <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} style={{ marginLeft: 'auto' }} />
                        )}
                      </>
                    )}
                  </TouchableOpacity>

                  {/* Title */}
                  <LiveText style={styles.title}>{bounty.title}</LiveText>
                  {((bounty as any)?.category) && (
                    <View style={styles.categoryPill}>
                      <Text style={styles.categoryPillText}>{formatCategoryLabel((bounty as any).category)}</Text>
                    </View>
                  )}

                  {/* Price and distance / Online badge */}
                  <View style={styles.priceDistanceContainer}>
                    <View style={styles.priceContainer}>
                      {(bounty as any).is_for_honor ? (
                        <Text style={styles.priceText}>♥ For Honor</Text>
                      ) : (
                        <LiveText style={styles.priceText}>${bounty.price}</LiveText>
                      )}
                    </View>
                    {bounty.work_type === 'online' ? (
                      <View style={styles.onlineBadge}>
                        <MaterialIcons name="wifi" size={14} color={theme.primaryLight} />
                        <Text style={styles.onlineText}>Online</Text>
                      </View>
                    ) : bounty.distance === null ? (
                      <Text style={styles.distanceText}>Location TBD</Text>
                    ) : (
                      <Text style={styles.distanceText}>{bounty.distance} mi away</Text>
                    )}
                  </View>

                  <View style={styles.takeHomeContainer}>
                    <TakeHomeBox takeHome={takeHome} showHowPaid={takeHomeReady} testID="detail-take-home" />
                  </View>

                  {/* Funding state + poster evidence, for anyone deciding whether
                      to apply. Not shown to the poster on their own bounty. */}
                  {!isOwnBounty && (
                    <BountyTrustSignals
                      bountyId={bounty.id}
                      posterId={posterId ? String(posterId) : null}
                      poster={normalizedPoster}
                    />
                  )}

                  {/* Description — omitted entirely when the bounty has none */}
                  <BountyRequirementsSummary value={bounty.requirements_payload} />
                  {!!description && (
                    <View style={styles.descriptionContainer}>
                      <Text style={styles.sectionHeader}>Description</Text>
                      <LiveText style={styles.descriptionText}>{description}</LiveText>
                    </View>
                  )}

                  {/* Additional Details - Timeline, Skills, Location, Deadline */}
                  {(scheduleSummary || bounty.skills_required || locationText || bounty.deadline) && (
                    <View style={styles.additionalDetailsContainer}>
                      <Text style={styles.sectionHeader}>Additional Details</Text>

                      {([
                        scheduleSummary && {
                          icon: 'schedule' as const,
                          color: theme.textSecondary,
                          label: 'When',
                          value: scheduleSummary,
                        },
                        bounty.skills_required && {
                          icon: 'build' as const,
                          color: theme.textSecondary,
                          label: 'Skills Required',
                          value: bounty.skills_required,
                        },
                        locationText && bounty.work_type !== 'online' && {
                          icon: 'place' as const,
                          color: theme.textSecondary,
                          label: 'Location',
                          value: locationText,
                        },
                        bounty.is_time_sensitive && bounty.deadline && {
                          icon: 'access-time' as const,
                          color: '#fbbf24',
                          label: '⚡ Deadline',
                          value: bounty.deadline,
                          urgent: true,
                        },
                      ].filter(Boolean) as DetailRow[]).map((detail, index, array) => (
                        <View key={detail.label} style={[styles.detailRow, index === array.length - 1 && { marginBottom: 0 }]}>
                          <MaterialIcons name={detail.icon} size={16} color={detail.color} />
                          <View style={styles.detailContent}>
                            <Text style={[styles.detailLabel, detail.urgent && { color: theme.warningText }]}>
                              {detail.label}
                            </Text>
                            <LiveText style={[styles.detailValue, detail.urgent && { color: theme.warningText, fontWeight: '600' }]}>
                              {detail.value}
                            </LiveText>
                          </View>
                        </View>
                      ))}
                    </View>
                  )}

                  {/* Non-image attachments (images shown in carousel above) */}
                  {(isLoadingAttachments || otherAttachments.length > 0) && (
                    <View style={styles.attachmentsSection}>
                      <Text style={styles.sectionHeader}>Attachments</Text>
                      {isLoadingAttachments ? (
                        <InlineLoader label="Loading attachments…" />
                      ) : (
                        <View style={styles.attachmentsContainer}>
                          {otherAttachments.map((attachment) => {
                            const sizeInMB = attachment.size ? (attachment.size / (1024 * 1024)).toFixed(1) : 'Unknown'
                            return (
                              <TouchableOpacity accessibilityRole="button"
                                key={attachment.id}
                                style={styles.attachmentItem}
                                onPress={() => handleAttachmentOpen(attachment)}
                              >
                                <View style={styles.attachmentIcon}>
                                  <MaterialIcons name="description" size={20} color={theme.textSecondary} />
                                </View>
                                <View style={styles.attachmentInfo}>
                                  <Text style={styles.attachmentName}>{attachment.name}</Text>
                                  <Text style={styles.attachmentSize}>
                                    {attachment.size ? `${sizeInMB} MB` : 'Unknown size'}
                                  </Text>
                                </View>
                                <View style={styles.downloadButton}>
                                  <MaterialIcons name="arrow-forward" size={16} color={theme.textSecondary} />
                                </View>
                              </TouchableOpacity>
                            )
                          })}
                        </View>
                      )}
                    </View>
                  )}
                </View>
              </View>

              {notesInline && (
                <View style={styles.inlineNotes} testID="detail-offer-notes">{offerNotes}</View>
              )}
            </ScrollView>

            {/* Apply section - message input + button */}
            <View style={styles.actionContainer}>
              {!notesInline && <View testID="detail-offer-notes">{offerNotes}</View>}
              <TouchableOpacity accessibilityRole="button"
                style={[
                  styles.acceptButton,
                  (hasApplied || isApplying) && styles.acceptButtonDisabled
                ]}
                onPress={() => handleApplyForBounty()}
                disabled={hasApplied || isApplying}
              >
                {isApplying ? (
                  <BusyLabel label={OFFER_COPY.sending} color="#fff" textStyle={styles.acceptButtonText} />
                ) : (
                  <Text style={styles.acceptButtonText}>
                    {hasApplied ? OFFER_COPY.offerSent : OFFER_COPY.offer}
                  </Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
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
  cardShadow: {
    borderRadius: 24,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: theme.isDark ? 0.15 : 0.1,
    shadowRadius: 8,
    elevation: 5,
    backgroundColor: 'transparent',
  },
  card: {
    flex: 1,
    backgroundColor: theme.surface,
    borderRadius: 24,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    // One continuous sheet: the header shares the sheet's surface and is set
    // off by a hairline, not a second colour band.
    backgroundColor: theme.surface,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.borderSubtle,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconButton: {
    padding: 8,
    marginRight: 4,
  },
  headerTitle: {
    marginLeft: 8,
    fontSize: 18,
    fontWeight: 'bold',
    letterSpacing: 1.6,
    color: theme.text,
  },
  closeButton: {
    padding: 8,
  },
  scrollContainer: {
    flex: 1,
    backgroundColor: theme.surface,
  },
  scrollContent: {
    padding: 16,
  },
  // The job sits directly on the sheet. It used to be a tinted, outlined
  // card inside the sheet with the pay breakdown as a third card inside
  // that; the radius stays so photos keep their rounded corners.
  bountyCard: {
    borderRadius: 12,
    overflow: 'hidden',
    marginBottom: 8,
  },
  cardContent: {
    paddingTop: 4,
  },
  userInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 12,
  },
  profileLoadingContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  userTextInfo: {
    flex: 1,
  },
  avatar: {
    width: 40,
    height: 40,
  },
  avatarFallback: {
    backgroundColor: theme.surfaceSecondary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarText: {
    color: theme.text,
    fontSize: 12,
  },
  username: {
    fontSize: 15,
    fontWeight: '600',
    color: theme.text,
  },
  postTime: {
    fontSize: 12,
    color: theme.textSecondary,
  },
  title: {
    ...theme.textStyles.title,
    color: theme.text,
    marginBottom: 12,
  },
  priceDistanceContainer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  takeHomeContainer: {
    marginBottom: 16,
  },
  onlineText: {
    fontSize: 12,
    fontWeight: '600',
    color: theme.primaryLight,
  },
  priceContainer: {
    backgroundColor: theme.primaryTint,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  priceText: {
    color: theme.primaryLight,
    fontSize: 17,
    fontWeight: '800',
  },
  distanceText: {
    fontSize: 14,
    color: theme.textSecondary,
  },
  onlineBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.primaryTint,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    gap: 4,
  },
  categoryPill: {
    marginTop: 8,
    alignSelf: 'flex-start',
    backgroundColor: theme.isDark ? withAlpha(theme.text, 0.06) : withAlpha(theme.primary, 0.08),
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  categoryPillText: {
    color: theme.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  honorBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#929497',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 4,
  },
  honorText: {
    color: theme.onPrimary,
    fontWeight: '800',
    fontSize: 13,
  },
  descriptionContainer: {
    marginBottom: 16,
  },
  additionalDetailsContainer: {
    marginBottom: 16,
    backgroundColor: theme.surfaceSecondary,
    padding: 12,
    borderRadius: 12,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: 8,
    gap: 10,
  },
  detailContent: {
    flex: 1,
  },
  detailLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: theme.textSecondary,
    marginBottom: 2,
  },
  detailValue: {
    fontSize: 14,
    color: theme.text,
    lineHeight: 18,
  },
  attachmentsSection: {
    marginBottom: 16,
  },
  sectionHeader: {
    fontSize: 14,
    fontWeight: '500',
    color: theme.textSecondary,
    marginBottom: 8,
  },
  descriptionText: {
    color: theme.text,
    fontSize: 14,
    lineHeight: 20,
  },
  attachmentsContainer: {
    gap: 8,
  },
  attachmentItem: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.surfaceSecondary,
    padding: 12,
    borderRadius: 8,
  },
  attachmentIcon: {
    width: 40,
    height: 40,
    borderRadius: 8,
    backgroundColor: theme.border,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  attachmentInfo: {
    flex: 1,
  },
  attachmentName: {
    fontSize: 14,
    color: theme.text,
  },
  attachmentSize: {
    fontSize: 12,
    color: theme.textSecondary,
  },
  downloadButton: {
    padding: 8,
  },
  imageCarousel: {
    position: 'relative',
    height: 220,
  },
  carouselImage: {
    height: 220,
  },
  carouselArrow: {
    position: 'absolute',
    top: 88,
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderRadius: 22,
    width: 44,
    height: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  carouselArrowLeft: {
    left: 10,
  },
  carouselArrowRight: {
    right: 10,
  },
  carouselDots: {
    position: 'absolute',
    bottom: 10,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
  },
  carouselDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: withAlpha(theme.text, 0.55),
  },
  carouselDotActive: {
    backgroundColor: '#fff',
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: -1,
  },
  actionContainer: {
    padding: 16,
    paddingTop: 16,
    backgroundColor: theme.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.borderSubtle,
  },
  acceptButton: {
    width: '100%',
    minHeight: 56,
    paddingVertical: 16,
    backgroundColor: theme.primary,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  acceptButtonDisabled: {
    backgroundColor: theme.primary,
    opacity: 0.6,
  },
  acceptButtonText: {
    color: theme.onPrimary,
    fontWeight: '700',
    fontSize: 17,
  },
  toldWrap: {
    marginBottom: 10,
  },
  // scrollContent already pads 16 on each side; more would squeeze the
  // notice to a word per line at 200% text.
  inlineNotes: {
    paddingTop: 0,
  },
  messageInput: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    color: theme.text,
    fontSize: 17,
    padding: 12,
    minHeight: 96,
    maxHeight: 220,
    marginBottom: 6,
    textAlignVertical: 'top',
  },
  messageMeta: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    marginBottom: 10,
  },
  messageRules: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
    color: theme.textSecondary,
  },
  messageErrorText: {
    color: theme.error,
    fontWeight: '600',
  },
  messageCounter: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.textSecondary,
  },
  });
}
