// The "My jobs" tab (key `messages`) renders MyJobsScreen: the one job that
// needs you, both sides. The messaging inbox (MessengerScreen) is reached from
// its header and preserved in ./messenger-screen.
import { MyJobsScreen } from "./my-jobs-screen"
// The Need Help tab hosts only the post-a-bounty flow. The original combined
// Work/Posts/Requests/New screen is preserved in app/tabs/postings-screen.
import { NeedHelpScreen } from "./need-help-screen"
import { ProfileScreen } from "app/tabs/profile-screen"
import { WalletScreen } from "app/tabs/wallet-screen"
import type { BountyFeedHandle } from 'components/bounty-feed'
import { BountyFeed } from 'components/bounty-feed'
import { ConnectionStatus } from 'components/connection-status'
import { TabOnScreenContext, TabPagerContext } from 'components/ui/tab-pager'
import type { TabPager } from 'components/ui/tab-pager'
import { MomentSheet } from '../../components/moments/MomentSheet'
import { PendingJobLinkOpener } from '../../components/pending-job-link-opener'
import { ResumeComposerSheet } from '../../components/resume-composer-sheet'
import { useResumeComposerPrompt } from '../hooks/useResumeComposerPrompt'
import { MomentsProvider } from '../../providers/moments-provider'
// Search moved to its own route (app/tabs/search.tsx) so we no longer render it inline.
import AsyncStorage from '@react-native-async-storage/async-storage'
import { BottomNav } from 'components/ui/bottom-nav'
import { ScreenLoader } from 'components/ui/screen-loader'
import { FloatingTabBar } from 'components/ui/floating-tab-bar'
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Animated, AppState, Keyboard, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { useAuthContext } from '../../hooks/use-auth-context'
import { useTabBackToFeed } from '../../hooks/useTabBackToFeed'
import { useConversations } from '../../hooks/useConversations'
import { useJobsWaitingCount } from '../../hooks/useJobsWaitingCount'
import { useApplicationAlerts } from '../../lib/applications/application-alerts-context'
import { useNotifications } from '../../lib/context/notification-context'
import { useBountyDraftInProgress } from '../hooks/useBountyDraft'
import { useAdmin } from '../../lib/admin-context'
import { ROUTES } from '../../lib/routes'
import { screenNameForBountyAppTab } from '../../lib/analytics/screen-name'
import { clearShellTab, trackShellTabView, type TabChangeSource } from '../../lib/analytics/screen-tracking'
import { ReplayMask } from '../../components/replay-mask'
import { API_TIMEOUTS } from '../../lib/config/network'
import { authProfileService } from '../../lib/services/auth-profile-service'
import { navigationIntent } from '../../lib/services/navigation-intent'
import {
  clearPendingOnboardingProfile,
  getOnboardingCompleteKey,
  readPendingOnboardingProfile,
} from '../../lib/storage/onboarding'
import { markLaunchReady } from '../../lib/launch/launch-state'
import { saveLastScreen } from '../../lib/storage/last-screen'
import { parseBountyAppTabParams, parseBountyAppTabUrl } from '../../lib/navigation/bounty-app-tab'
import { composerEntryKindForLink, composerEntryKindForPath, type ComposerEntryKind } from '../../lib/analytics/composer-entry'
import { subscribeComposerRequests } from '../../lib/navigation/composer-request'
import { useAppThemeContext } from '../../lib/themes/AppThemeContext'

// Main tab bar style. FloatingTabBar is the compact floating pill; BottomNav
// is the classic full-width bar with the raised crosshair, kept for later —
// swap this line back to `BottomNav` to restore it.
const MainTabBar: typeof BottomNav = FloatingTabBar

// Left-to-right order of the tabs you can swipe between — must match the
// FloatingTabBar order. Admin is never swipeable: it pushes its own route
// rather than rendering in this shell. When the admin tab replaces Profile
// in the bar, Profile drops out of the swipe order too.
const SWIPE_ORDER = ['messages', 'wallet', 'bounty', 'postings', 'profile']
const SWIPE_ORDER_WITH_ADMIN = ['messages', 'wallet', 'bounty', 'postings']

// One page of the native pager, exactly one pager wide. Memoised so a shell
// re-render (the tab bar highlight, the unread badge) that hands it the same
// size and the same memoised screen element skips the screen entirely.
const PagerPage = memo(function PagerPage({
  width,
  height,
  children,
}: {
  width: number
  height: number
  children: React.ReactNode
}) {
  return <View style={{ width, height }}>{children}</View>
})

function BountyAppInner() {
  const router = useRouter()
  const { theme } = useAppThemeContext()
  // `tab` picks the tab (legacy `screen` is read too, though expo-router
  // usually strips it — see lib/navigation/bounty-app-tab.ts).
  const { tab, screen, initialTab, bountyId: linkBountyId, source, entry: composerEntryParam } = useLocalSearchParams<{ tab?: string, screen?: string, initialTab?: string, bountyId?: string, source?: string, entry?: string }>()
  const { isAdmin, isAdminTabEnabled } = useAdmin()
  // Get current user ID from auth context (reactive to auth state changes)
  const { session, isLoading, profile } = useAuthContext()
  const currentUserId = session?.user?.id

  // Fallback: check AsyncStorage for onboarding completion in case the Supabase
  // profile update didn't propagate to AuthContext before this component mounted.
  // Scoped per-user so a prior user's flag cannot bypass a new user's onboarding.
  // null = not yet checked, true = completed, false = not completed.
  const [storageOnboardingDone, setStorageOnboardingDone] = useState<boolean | null>(null)
  // Track whether we have already attempted to repair the Supabase onboarding flag
  // so we don't issue repeated update calls on every render.
  const repairAttemptedRef = useRef(false)

  // Tracks whether the profile row actually exists when the local flag is set but
  // profile is null in AuthContext (Supabase propagation lag vs truly missing row).
  // null = not yet checked / not applicable, true = row exists OR could not be
  // determined, false = row *confirmed* missing.
  //
  // "Could not be determined" deliberately resolves to true: this check exists
  // only to catch the rare deleted-profile case, and its failure mode must not
  // be to eject a legitimately onboarded user into onboarding. See
  // authProfileService.profileRowStatus.
  const [profileVerifiedForLocalFlag, setProfileVerifiedForLocalFlag] = useState<boolean | null>(null)

  useEffect(() => {
    if (!currentUserId) {
      // No authenticated user — no need to check storage; resolve immediately.
      setStorageOnboardingDone(false)
      return
    }
    AsyncStorage.getItem(getOnboardingCompleteKey(currentUserId))
      .then(val => setStorageOnboardingDone(val === 'true'))
      .catch(() => setStorageOnboardingDone(false))
  }, [currentUserId])

  // Reset verification flag when the authenticated user changes so a prior user's
  // result cannot bleed into the next user's session. No guard needed — the state
  // starts as null and resetting to null on every userId change (including initial
  // mount) is intentional to ensure a clean slate per session.
  useEffect(() => {
    setProfileVerifiedForLocalFlag(null)
  }, [currentUserId])

  // When the local flag says onboarding is done but the AuthContext profile is still
  // null, verify that the Supabase profile row actually exists before allowing entry
  // to the main app. A completely missing row causes cascading null-access failures.
  useEffect(() => {
    if (profile != null) {
      // Profile is present in AuthContext — no separate fetch needed.
      setProfileVerifiedForLocalFlag(true)
      return
    }
    if (storageOnboardingDone !== true || !currentUserId || isLoading) {
      // Not in the scenario that requires an existence check.
      return
    }
    // Guard against stale results when the effect re-runs before the fetch resolves.
    let cancelled = false
    // Safety timeout: if the Supabase lookup hangs (e.g. a non-responsive
    // project, or a radio that hasn't woken up yet after the app was resumed)
    // stop blocking on it so the loading screen doesn't spin forever. A hang
    // tells us nothing about whether the row exists, so we let the user
    // through on the strength of their local onboarding flag rather than
    // sending them back through onboarding.
    const safetyTimeoutId = setTimeout(() => {
      if (!cancelled) setProfileVerifiedForLocalFlag(true)
    }, API_TIMEOUTS.DEFAULT)
    authProfileService
      .profileRowStatus(currentUserId)
      .then(status => {
        clearTimeout(safetyTimeoutId)
        // Only a *confirmed* absence forces onboarding. 'unknown' (network
        // error, expired JWT mid-refresh, Supabase unreachable) keeps the
        // user in the app — this is the resume-from-background path, where a
        // failed request is far more likely than a deleted account.
        if (!cancelled) setProfileVerifiedForLocalFlag(status !== 'missing')
      })
      .catch(() => {
        clearTimeout(safetyTimeoutId)
        if (!cancelled) setProfileVerifiedForLocalFlag(true)
      })
    return () => {
      cancelled = true
      clearTimeout(safetyTimeoutId)
    }
  }, [storageOnboardingDone, profile, currentUserId, isLoading])

  // Background repair: when the local flag says onboarding is done but the Supabase
  // profile still has onboarding_completed !== true (e.g. the write failed due to a
  // bad network), silently update the profile so future restarts work correctly.
  // The answers from onboarding whose write wasn't confirmed (kept by
  // useCompleteOnboarding) are written with it, then dropped from the device.
  useEffect(() => {
    if (
      repairAttemptedRef.current ||
      storageOnboardingDone !== true ||
      !currentUserId ||
      profile == null
    ) {
      return
    }
    // Mark that a repair attempt is in-flight to avoid duplicate updates.
    repairAttemptedRef.current = true
    const userId = currentUserId
    void (async () => {
      const pending = await readPendingOnboardingProfile(userId)
      if (!pending && profile.onboarding_completed === true) return
      const updated = await authProfileService.updateProfile({
        ...(pending ?? {}),
        onboarding_completed: true,
      } as any)
      if (updated) {
        if (pending) await clearPendingOnboardingProfile(userId)
        return
      }
      // updateProfile reports failure as null, not a throw. The local flag is
      // still the fallback; let a later profile refresh retry the repair.
      repairAttemptedRef.current = false
    })().catch(() => {
      repairAttemptedRef.current = false
    })
  }, [storageOnboardingDone, currentUserId, profile])

  // Admin tab is only shown if user has admin permissions AND has enabled the toggle
  const showAdminTab = isAdmin && isAdminTabEnabled
  const linkTarget = parseBountyAppTabParams({ tab, screen, initialTab, bountyId: linkBountyId })
  const paramScreen: string = linkTarget.tab ?? 'bounty'
  const paramInitialTab: string | undefined = linkTarget.initialTab
  const [activeScreen, setActiveScreenState] = useState(paramScreen)
  // composer_opened.entry_kind for the current visit to the Post tab (see
  // lib/analytics/composer-entry.ts). Arriving on it by link is a deep link
  // unless the link names its kind (the founder note: post_onboarding). Set
  // by whatever sends the poster there; reset to tab_visit on leaving.
  const [composerEntryKind, setComposerEntryKind] = useState<ComposerEntryKind>(() =>
    paramScreen === 'postings' ? composerEntryKindForLink(composerEntryParam) : 'tab_visit'
  )

  // Reports this tab shell's visible screen for analytics. Switching tabs
  // here (via BottomNav) never changes the route, so ScreenTracker in
  // app/_layout.tsx can't see it — this shell owns its own screen-view
  // calls instead, including the initial tab on arrival (tagged
  // 'notification' when opened from a notification deep link, 'push'
  // otherwise; later same-session tab switches are always 'tab').
  const isFirstActiveScreenReport = useRef(true)
  // What made the last tab change (set by commitScreen). The report below
  // says 'swipe' for a swipe and 'tab' for anything else; the composer
  // carries the full value on post_step_abandoned as tab_change_source.
  const tabChangeSourceRef = useRef<TabChangeSource | null>(null)
  const getTabChangeSource = useCallback(() => tabChangeSourceRef.current, [])
  useEffect(() => {
    const navSource = isFirstActiveScreenReport.current
      ? (source === 'notification' ? 'notification' : 'push')
      : tabChangeSourceRef.current === 'swipe' ? 'swipe' : 'tab'
    isFirstActiveScreenReport.current = false
    trackShellTabView(screenNameForBountyAppTab(activeScreen), { source: navSource })
    // Only the tab identity should retrigger this — `source` is read once,
    // on the very first report.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScreen])
  useEffect(() => clearShellTab, [])

  const [showBottomNav, setShowBottomNav] = useState(true)
  const [pendingInitialTab, setPendingInitialTab] = useState<string | undefined>(paramInitialTab)
  // The job a link is about (e.g. "Review hunters"), handed to My Jobs with the segment.
  const [pendingLinkBountyId, setPendingLinkBountyId] = useState<string | undefined>(linkTarget.bountyId)

  // ── Swipe between tabs ────────────────────────────────────────────────
  // The tabs sit side by side in a native horizontal paging ScrollView —
  // the platform's own pager (UIScrollView paging on iOS), as Instagram
  // uses: it tracks the finger 1:1 from the first point, can be caught and
  // reversed mid-fling, and settles with native momentum, all on the UI
  // thread. JS only hears about it to move the tab bar highlight (at the
  // halfway point) and to commit the new tab once the pager comes to rest.
  //
  // A tab mounts the first time it is visited or becomes a neighbour of the
  // current tab, and then stays mounted, so swiping never waits on a mount.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [pagerSize, setPagerSize] = useState({ width: windowWidth, height: windowHeight })
  const pageWidth = pagerSize.width
  const swipeOrder = showAdminTab ? SWIPE_ORDER_WITH_ADMIN : SWIPE_ORDER
  // The tab bar highlight. Runs ahead of activeScreen: it follows the pager
  // live, while activeScreen commits only once the pager settles.
  const [barScreen, setBarScreen] = useState(paramScreen)
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<string>>(() => new Set([paramScreen]))
  // Read by setActiveScreen, which must know synchronously whether a tab's
  // page is already rendered.
  const mountedTabsRef = useRef(mountedTabs)
  mountedTabsRef.current = mountedTabs

  const pagerRef = useRef<ScrollView>(null)
  // The native pager's gesture, so a swipe nested inside a tab (the Inbox
  // segments) can make it wait — see components/ui/tab-pager.ts.
  const pagerGesture = useMemo(() => Gesture.Native(), [])
  // JS-side committed state, read synchronously by scroll callbacks that
  // can fire several times before React re-renders.
  const activeRef = useRef(paramScreen)
  const barRef = useRef(paramScreen)
  const swipeOrderRef = useRef(swipeOrder)
  swipeOrderRef.current = swipeOrder
  const pageWidthRef = useRef(pageWidth)
  pageWidthRef.current = pageWidth
  const lastOffsetXRef = useRef(0)
  const draggingRef = useRef(false)
  // Set when a finger starts dragging the pager and held through the
  // momentum that follows, so only a settle a real swipe started can commit
  // a tab. The pager can also move with no drag: on iOS, focusing a field in
  // the composer can scroll it, and that animated scroll ends with the same
  // momentum-end event a swipe does. Without this, tapping the Post tab's
  // title field could land the poster on Home 0.3 s later.
  const userDragRef = useRef(false)
  // A tap to a tab that isn't mounted yet: committed first (so the target
  // mounts), then the pager jumps there once React has rendered it.
  const [pendingJump, setPendingJump] = useState<string | null>(null)

  // Mount `key` and its swipe neighbours (they stay mounted from then on).
  const mountAround = useCallback((key: string) => {
    const order = swipeOrderRef.current
    const idx = order.indexOf(key)
    const wanted = [key, order[idx - 1], order[idx + 1]].filter(
      (k): k is string => typeof k === 'string'
    )
    setMountedTabs(prev => {
      if (wanted.every(k => prev.has(k))) return prev
      const next = new Set(prev)
      wanted.forEach(k => next.add(k))
      return next
    })
  }, [])

  // The current tab's neighbours mount once the shell has painted, not in
  // the same frame as the tab itself.
  useEffect(() => {
    mountAround(activeScreen)
  }, [activeScreen, mountAround])

  const setBar = useCallback((key: string) => {
    if (barRef.current === key) return
    barRef.current = key
    setBarScreen(key)
  }, [])

  const commitScreen = useCallback((key: string, changeSource: TabChangeSource) => {
    setBar(key)
    if (activeRef.current === key) return
    activeRef.current = key
    tabChangeSourceRef.current = changeSource
    setActiveScreenState(key)
  }, [setBar])

  // Only the pager's own scroll callbacks commit through here (a swipe).
  const commitIndex = useCallback((idx: number) => {
    const key = swipeOrderRef.current[idx]
    if (!key) return
    commitScreen(key, 'swipe')
  }, [commitScreen])

  const scrollToIndex = useCallback((idx: number, animated: boolean) => {
    const x = idx * pageWidthRef.current
    lastOffsetXRef.current = x
    // A jump supersedes any swipe still settling.
    userDragRef.current = false
    pagerRef.current?.scrollTo?.({ x, y: 0, animated })
  }, [])

  // The pager came to rest at `x`. After a swipe that commits the page it
  // rests on; after any other move it goes back to the current tab.
  const settlePager = useCallback((x: number) => {
    const width = pageWidthRef.current
    if (width <= 0) return
    const idx = Math.round(x / width)
    if (userDragRef.current) {
      userDragRef.current = false
      commitIndex(idx)
      return
    }
    const activeIdx = swipeOrderRef.current.indexOf(activeRef.current)
    if (activeIdx === -1) return
    setBar(activeRef.current)
    if (idx !== activeIdx) scrollToIndex(activeIdx, false)
  }, [commitIndex, setBar, scrollToIndex])

  const onPagerScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const x = e.nativeEvent.contentOffset.x
    lastOffsetXRef.current = x
    const width = pageWidthRef.current
    if (width <= 0) return
    const key = swipeOrderRef.current[Math.round(x / width)]
    if (key) setBar(key)
  }, [setBar])

  const onPagerScrollBeginDrag = useCallback(() => {
    draggingRef.current = true
    userDragRef.current = true
    Keyboard.dismiss()
  }, [])

  // Released exactly on a page boundary there is no momentum phase (and so
  // no momentum-end event) — commit straight away.
  const onPagerScrollEndDrag = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    draggingRef.current = false
    const x = e.nativeEvent.contentOffset.x
    const width = pageWidthRef.current
    if (width <= 0) return
    const idx = Math.round(x / width)
    if (Math.abs(x - idx * width) < 1) settlePager(x)
  }, [settlePager])

  const onPagerSettled = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    settlePager(e.nativeEvent.contentOffset.x)
  }, [settlePager])

  // Every programmatic tab change (tab bar taps, a child's onBack, a
  // navigation intent) goes through here. Like a native tab bar, a tap
  // switches at once — the content is there on the next frame and only the
  // tab bar's capsule slides. Swiping between tabs is the pager's own
  // gesture and is unaffected.
  const switchTab = useCallback((next: string, changeSource: TabChangeSource) => {
    const prev = activeRef.current
    if (next === prev) return
    Keyboard.dismiss()
    const toIdx = swipeOrderRef.current.indexOf(next)
    // A neighbour is always mounted already: jump now. Anything further is
    // mounted in the same render as the commit and jumped to once it has
    // rendered, so the pager never lands on an empty page.
    if (toIdx !== -1 && mountedTabsRef.current.has(next)) {
      commitScreen(next, changeSource)
      scrollToIndex(toIdx, false)
      return
    }
    mountAround(next)
    commitScreen(next, changeSource)
    if (toIdx !== -1) setPendingJump(next)
  }, [scrollToIndex, commitScreen, mountAround])
  // Everything but a tab bar tap: a child's onBack, a CTA, a link, Android back.
  const setActiveScreen = useCallback((next: string) => switchTab(next, 'programmatic'), [switchTab])

  // Jump once the target tab has rendered (it may have just mounted), so the
  // pager never lands on an empty page.
  useEffect(() => {
    if (!pendingJump) return
    setPendingJump(null)
    const idx = swipeOrderRef.current.indexOf(pendingJump)
    if (idx !== -1) scrollToIndex(idx, false)
  }, [pendingJump, scrollToIndex])

  // Keep the pager on the current tab when its geometry changes underneath
  // it: rotation / a resized window, or the admin toggle changing the order.
  useEffect(() => {
    const idx = swipeOrder.indexOf(activeRef.current)
    if (idx !== -1) scrollToIndex(idx, false)
  }, [pageWidth, swipeOrder, scrollToIndex])

  const onPagerLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setPagerSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
    // The pager first lays out only after the loading screen, and its
    // contentOffset is the tab from the first render. If a link moved the
    // tab in between (its scrollTo hit no pager yet), put the pager on the
    // current tab now so it doesn't show one tab while another is active.
    if (draggingRef.current || width <= 0) return
    const idx = swipeOrderRef.current.indexOf(activeRef.current)
    if (idx === -1) return
    const x = idx * width
    lastOffsetXRef.current = x
    pagerRef.current?.scrollTo?.({ x, y: 0, animated: false })
  }, [])

  const activeIdx = swipeOrder.indexOf(activeScreen)
  const initialPagerOffset = useMemo(
    () => ({ x: Math.max(0, swipeOrder.indexOf(paramScreen)) * windowWidth, y: 0 }),
    // Only the first render's offset matters; later moves go through scrollTo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )
  const swipeEnabled = showBottomNav && activeIdx !== -1

  // The pager's live scroll position, natively driven, for anything that has
  // to follow a swipe frame by frame on the UI thread.
  const pagerScrollX = useRef(new Animated.Value(initialPagerOffset.x)).current
  const onPagerScrollEvent = useMemo(
    () =>
      Animated.event([{ nativeEvent: { contentOffset: { x: pagerScrollX } } }], {
        useNativeDriver: true,
        listener: onPagerScroll,
      }),
    [pagerScrollX, onPagerScroll]
  )
  const tabPager = useMemo<TabPager>(
    () => ({ gesture: pagerGesture, scrollX: pagerScrollX, pageWidth, order: swipeOrder }),
    [pagerGesture, pagerScrollX, pageWidth, swipeOrder]
  )

  // Track total unread message count for the bottom nav badge
  const { totalUnreadCount: unreadMessageCount } = useConversations()
  // People who applied and haven't been looked at: same badge, same tab.
  const { newCount: newApplicantCount } = useApplicationAlerts()
  // Work to check, a cancellation to answer, a change to make: same badge.
  const { unreadCount: unreadNotificationCount } = useNotifications()
  const jobsWaitingCount = useJobsWaitingCount(currentUserId, `${activeScreen}:${unreadNotificationCount}`)
  // Same per-user draft the composer autosaves to — drives the Post tab's
  // "unfinished post" dot (the composer itself offers the resume).
  const postDraftPending = useBountyDraftInProgress(currentUserId)
  // App-open "your draft is waiting" sheet for a draft left by switching
  // tabs. Continue opens the composer, which starts on the Task step.
  const resumePrompt = useResumeComposerPrompt(currentUserId, activeScreen)
  const { onContinue: answerResumePrompt } = resumePrompt
  const continueToComposer = useCallback(() => {
    answerResumePrompt()
    if (activeRef.current !== 'postings') setComposerEntryKind('resume')
    setActiveScreen('postings')
  }, [answerResumePrompt, setActiveScreen])

  // Ref to the BountyFeed component — used for scroll-to-top and refresh on tab repress
  const bountyFeedRef = useRef<BountyFeedHandle>(null)

  // Handler for when bounty tab is pressed while already active - scroll to top and refresh
  const handleBountyTabRepress = useCallback(() => {
    bountyFeedRef.current?.handleTabRepress()
  }, [])

  // Consume any pending navigation intent and apply active screen / initialTab.
  useEffect(() => {
    let mounted = true
    ;(async () => {
      try {
        const pending = await navigationIntent.getAndClearPendingNavigation()
        if (!pending || !mounted) return
        // The pending path names the tab (`tab`, or legacy `screen`) and
        // the Inbox segment (`initialTab`).
        const target = parseBountyAppTabUrl(pending)
        if (target.tab === 'postings' && activeRef.current !== 'postings') {
          setComposerEntryKind(composerEntryKindForPath(pending))
        }
        if (target.tab) setActiveScreen(target.tab)
        if (target.initialTab) {
          setPendingInitialTab(target.initialTab)
          setPendingLinkBountyId(target.bountyId)
        }
      } catch (err) {
        // ignore
      }
    })()
    return () => { mounted = false }
    // Consume the pending intent once, on mount — not again whenever the
    // swipe order (and so setActiveScreen's identity) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A link that reaches this shell while it is already mounted (expo-router
  // reusing the route with new params, e.g. web history) moves it as well:
  // the tab, and the Inbox segment. The first render's params are already
  // applied by the initial state above.
  const linkKey = `${linkTarget.tab ?? ''}|${linkTarget.initialTab ?? ''}|${linkTarget.bountyId ?? ''}`
  const appliedLinkKeyRef = useRef(linkKey)
  useEffect(() => {
    if (appliedLinkKeyRef.current === linkKey) return
    appliedLinkKeyRef.current = linkKey
    if (linkTarget.tab === 'postings' && activeRef.current !== 'postings') {
      setComposerEntryKind(composerEntryKindForLink(composerEntryParam))
    }
    if (linkTarget.tab) setActiveScreen(linkTarget.tab)
    if (linkTarget.initialTab) {
      setPendingInitialTab(linkTarget.initialTab)
      setPendingLinkBountyId(linkTarget.bountyId)
    }
    // linkKey captures every field of linkTarget used here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkKey, setActiveScreen])

  // If the admin tab is selected, navigate to the admin route from an effect
  // to avoid triggering navigation/state updates during render (which causes
  // the "Cannot update a component while rendering a different component" error).
  //
  // The console is its own stack screen, so the shell must not stay parked on
  // 'admin' (it renders nothing for it): backing out of the console used to
  // land on an empty shell, and tapping Admin again was a no-op because the
  // state never changed — the operator was stuck (GitHub #807).
  useEffect(() => {
    if (activeScreen === 'admin' && showAdminTab) {
      // The console opens on the Today inbox (OPS-01); the Dashboard is one tap from there.
      router.push(ROUTES.ADMIN.TODAY)
      setActiveScreen('bounty')
    }
  }, [activeScreen, showAdminTab, router, setActiveScreen])

  const handleNavigate = useCallback((next: string) => {
    if (next === 'admin') {
      if (showAdminTab) router.push(ROUTES.ADMIN.TODAY)
      return
    }
    switchTab(next, 'tap')
  }, [showAdminTab, router, switchTab])

  // Android hardware back returns to the feed from the other tabs, instead
  // of closing the app. See useTabBackToFeed for why it is focus-scoped.
  const showFeed = useCallback(() => setActiveScreen('bounty'), [setActiveScreen])
  useTabBackToFeed(activeScreen, showFeed)

  // Screen elements are memoised so React skips them on shell re-renders
  // (the tab bar highlight moving on release, unread-count updates) — only
  // a change to a screen's own props re-renders it.
  const backToFeed = useCallback(() => setActiveScreen('bounty'), [setActiveScreen])
  const refreshFeed = useCallback(() => bountyFeedRef.current?.refresh(), [])
  // BountyFeed only ever compares activeScreen against 'bounty', so it gets
  // just that distinction; the raw value would re-render the whole feed on
  // every tab change.
  const feedActiveScreen = activeScreen === 'bounty' ? 'bounty' : 'elsewhere'
  const inboxInitialTab = pendingInitialTab ?? paramInitialTab
  const feedPage = useMemo(
    () => (
      <BountyFeed
        ref={bountyFeedRef}
        activeScreen={feedActiveScreen}
        setActiveScreen={setActiveScreen}
        currentUserId={currentUserId}
      />
    ),
    [feedActiveScreen, setActiveScreen, currentUserId]
  )
  const walletPage = useMemo(
    () => (
      <ReplayMask>
        <WalletScreen onBack={backToFeed} />
      </ReplayMask>
    ),
    [backToFeed]
  )
  const profilePage = useMemo(() => <ProfileScreen onBack={backToFeed} />, [backToFeed])
  // MyJobsScreen and NeedHelpScreen take activeScreen but never read it; a
  // constant keeps them from re-rendering on every tab change. `isActive`
  // only flips when the pager settles on / leaves My Jobs, and holds back a
  // link's "Who offered" sheet (and its application_viewed analytics) while
  // the tab is preloaded beside Wallet.
  const inboxIsActive = activeScreen === 'messages'
  // Set when a new bounty's page is about to cover My Jobs (showInMyJobs
  // below); cleared once the shell is the screen in front again.
  const [inboxCovered, setInboxCovered] = useState(false)
  useFocusEffect(useCallback(() => setInboxCovered(false), []))
  const inboxPage = useMemo(
    () => (
      <ReplayMask>
        <MyJobsScreen
          initialTab={inboxInitialTab}
          linkBountyId={pendingLinkBountyId}
          onBack={backToFeed}
          activeScreen="messages"
          setActiveScreen={setActiveScreen}
          onBountyAccepted={refreshFeed} // Refresh feed when a bounty is accepted
          isActive={inboxIsActive}
          isCovered={inboxCovered}
        />
      </ReplayMask>
    ),
    [inboxInitialTab, pendingLinkBountyId, backToFeed, setActiveScreen, refreshFeed, inboxIsActive, inboxCovered]
  )
  // The Post tab is preloaded like every other neighbour, so it slides in
  // fully rendered instead of mounting the whole composer after the slide.
  // It only becomes `isActive` once the pager comes to rest on it (that is
  // when activeScreen commits): until then CreateBountyFlow is inert (no
  // funnel analytics, back handler or status-bar tint), so sitting beside
  // Home, or being swiped past, logs nothing.
  const postIsActive = activeScreen === 'postings'
  // Set when something other than the Post tab sends the poster to the
  // composer, so it can report where they came from.
  const [composerEntryPoint, setComposerEntryPoint] = useState<string | undefined>(undefined)
  const openComposer = useCallback((entryPoint: string) => {
    // A composer already on screen has reported its own entry point.
    if (activeRef.current !== 'postings') {
      setComposerEntryPoint(entryPoint)
      setComposerEntryKind('cta')
    }
    setActiveScreen('postings')
  }, [setActiveScreen])
  // Screens pushed over the shell (Search's "Post this") send the poster to
  // the composer through lib/navigation/composer-request.ts. Listened to only
  // while focused, so the switch happens once the shell is back on screen.
  // It commits first and jumps after the render: the shell's pager is
  // re-laid out as it comes back into view, which snaps it to the committed
  // tab. (When tab switches still animated, a switch that committed only
  // after its scroll settled lost that race and landed back on Home.)
  const openComposerFromElsewhere = useCallback((entryPoint: string) => {
    if (activeRef.current === 'postings') return
    setComposerEntryPoint(entryPoint)
    setComposerEntryKind('cta')
    mountAround('postings')
    commitScreen('postings', 'programmatic')
    setPendingJump('postings')
  }, [mountAround, commitScreen])
  useFocusEffect(
    useCallback(() => subscribeComposerRequests(openComposerFromElsewhere), [openComposerFromElsewhere])
  )
  // Lasts for one visit: the next tap on the Post tab is just a tab tap.
  useEffect(() => {
    if (activeScreen !== 'postings' && barScreen !== 'postings') {
      setComposerEntryPoint(undefined)
      setComposerEntryKind('tab_visit')
    }
  }, [activeScreen, barScreen])
  // A bounty was just posted: My Jobs, on that bounty, goes under its page.
  const showInMyJobs = useCallback((bountyId: string) => {
    setPendingInitialTab('myPostings')
    setPendingLinkBountyId(bountyId)
    setInboxCovered(true)
    setActiveScreen('messages')
  }, [setActiveScreen])
  const postPage = useMemo(
    () => (
      <NeedHelpScreen
        activeScreen="postings"
        setActiveScreen={setActiveScreen}
        onBountyPosted={refreshFeed} // Refresh feed when a new bounty is posted
        onShowInMyJobs={showInMyJobs}
        setShowBottomNav={setShowBottomNav}
        isActive={postIsActive}
        entryPoint={composerEntryPoint}
        entryKind={composerEntryKind}
        getTabChangeSource={getTabChangeSource}
      />
    ),
    [setActiveScreen, refreshFeed, showInMyJobs, postIsActive, composerEntryPoint, composerEntryKind, getTabChangeSource]
  )
  const pageFor = (key: string): React.ReactNode => {
    switch (key) {
      case 'wallet': return walletPage
      case 'profile': return profilePage
      case 'messages': return inboxPage
      case 'postings': return postPage
      default: return null
    }
  }
  // Remember the visible tab so a cold start can reopen it (see
  // lib/storage/last-screen.ts and the root gate in app/index.tsx). Saved on
  // every switch and again when the app leaves the foreground, so the
  // restore window counts from when the user actually left.
  const activeScreenRef = useRef(activeScreen)
  activeScreenRef.current = activeScreen
  useEffect(() => {
    if (!currentUserId || activeScreen === 'admin') return
    void saveLastScreen(currentUserId, activeScreen)
  }, [activeScreen, currentUserId])
  useEffect(() => {
    if (!currentUserId) return
    const sub = AppState.addEventListener('change', next => {
      if ((next === 'background' || next === 'inactive') && activeScreenRef.current !== 'admin') {
        void saveLastScreen(currentUserId, activeScreenRef.current)
      }
    })
    return () => sub.remove()
  }, [currentUserId])

  // True while we are still waiting for async checks to complete:
  // - auth loading, OR
  // - per-user storage flag not yet read, OR
  // - profile row existence check in flight (local flag set but profile null)
  const isVerificationInProgress =
    isLoading ||
    storageOnboardingDone === null ||
    (storageOnboardingDone === true && profile == null && profileVerifiedForLocalFlag === null)

  // The shell's real content (or its onboarding redirect) is about to render:
  // the launch screen can lift (lib/launch/launch-state.ts).
  const shellSettled = !!session && !isVerificationInProgress
  useEffect(() => {
    if (shellSettled) markLaunchReady('home')
  }, [shellSettled])

  // Redirect unauthenticated users immediately — do not wait for AsyncStorage.
  if (!isLoading && !session) {
    if (__DEV__) {
      console.log('[bounty-app] Not authenticated, redirecting to index')
    }
    return <Redirect href="/" />
  }

  if (isVerificationInProgress) {
    return <ScreenLoader label="Loading..." />
  }

  // Guard: redirect users who haven't completed onboarding to the onboarding flow.
  // The profile is the authoritative source: if it explicitly marks onboarding as
  // required or incomplete, always redirect — even if the local flag says done.
  // Only when the profile is still null (Supabase propagation lag) do we fall back
  // to the local per-user flag to avoid looping back to the username screen.
  // Additionally, when the profile row is confirmed missing (profileVerifiedForLocalFlag
  // is false), force onboarding regardless — the local flag is stale.
  if (
    !isLoading &&
    session &&
    (
      // If the profile explicitly indicates onboarding is required OR
      // the profile is null/undefined and the per-user storage flag says not done,
      // redirect to onboarding. However, allow the per-user AsyncStorage
      // flag to temporarily override an authored `onboarding_completed: false`
      // value to reduce redirect loops when the DB/profile hasn't propagated yet.
      (profile != null && (profile.needs_onboarding === true || (profile.onboarding_completed === false && !storageOnboardingDone))) ||
      (profile == null && !storageOnboardingDone) ||
      // Profile row confirmed missing despite the local flag being set — stale flag.
      (profile == null && storageOnboardingDone === true && profileVerifiedForLocalFlag === false)
    )
  ) {
    if (__DEV__) {
      console.log('[bounty-app] Profile incomplete or onboarding not done, redirecting to onboarding')
    }
    return <Redirect href="/onboarding" />
  }

  return (
    <MomentsProvider
      activeScreen={activeScreen}
      targetScreen={barScreen}
      onContinueTo={setActiveScreen}
      onOpenComposer={openComposer}
      suppressed={resumePrompt.draftTitle !== null}
    >
      {/* Which tab is on screen (flips with the tab bar, halfway through a
          swipe), so a tab can state the status-bar icon colour its own top
          edge needs — see TabStatusBarStyle. */}
      <TabOnScreenContext.Provider value={barScreen}>
      <View style={{ flex: 1, backgroundColor: theme.background, position: 'relative' }}>
        {/* Connection Status Banner - appears at top when offline */}
        <ConnectionStatus showQueueCount={true} />

        <TabPagerContext.Provider value={tabPager}>
          <GestureDetector gesture={pagerGesture}>
            <Animated.ScrollView
              ref={pagerRef}
              style={StyleSheet.absoluteFill}
              onLayout={onPagerLayout}
              horizontal
              pagingEnabled
              scrollEnabled={swipeEnabled}
              contentOffset={initialPagerOffset}
              showsHorizontalScrollIndicator={false}
              directionalLockEnabled
              decelerationRate="fast"
              disableIntervalMomentum
              overScrollMode="never"
              // The pager must never claim taps meant for the tabs inside it
              // (e.g. a Post CTA while its keyboard is up), and must not
              // compete with the tabs' own lists for status-bar scroll-to-top.
              keyboardShouldPersistTaps="always"
              scrollsToTop={false}
              scrollEventThrottle={16}
              onScroll={onPagerScrollEvent}
              onScrollBeginDrag={onPagerScrollBeginDrag}
              onScrollEndDrag={onPagerScrollEndDrag}
              onMomentumScrollEnd={onPagerSettled}
            >
              {swipeOrder.map(key => (
                <PagerPage key={key} width={pageWidth} height={pagerSize.height}>
                  {/* BountyFeed is always mounted to preserve scroll
                      position/cached data; the others mount on first visit
                      or once they neighbour the current tab. */}
                  {key === 'bounty' ? feedPage : mountedTabs.has(key) ? pageFor(key) : null}
                </PagerPage>
              ))}
            </Animated.ScrollView>
          </GestureDetector>
        </TabPagerContext.Provider>

        {/* A tab outside the swipe order (Profile while the Admin tab has
            taken its place in the bar) shows over the pager instead. */}
        {activeIdx === -1 && activeScreen !== 'admin' && (
          <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.background }]}>
            {pageFor(activeScreen)}
          </View>
        )}

        {showBottomNav && (
          <MainTabBar activeScreen={barScreen} onNavigate={handleNavigate} showAdmin={showAdminTab} onBountyTabRepress={handleBountyTabRepress} unreadMessageCount={unreadMessageCount} newApplicantCount={newApplicantCount} jobsWaitingCount={jobsWaitingCount} postDraftPending={postDraftPending} />
        )}

        {/* Moments Queue host — global, so a contextual activation prompt
            (verify identity, set up payouts, enable notifications, etc.)
            can surface over any tab, not just right after onboarding. */}
        <MomentSheet />
        {/* The shared job someone opened before they had signed in or up. */}
        <PendingJobLinkOpener />
        <ResumeComposerSheet
          draftTitle={resumePrompt.draftTitle}
          onContinue={continueToComposer}
          onDismiss={resumePrompt.onDismiss}
        />
      </View>
      </TabOnScreenContext.Provider>
    </MomentsProvider>
  )
}

export function BountyApp() {
  return <BountyAppInner />
}

// Styles — container background is intentionally sourced from BountyAppInner's theme hook
export default function BountyAppRoute() {
  return <BountyApp />
}
