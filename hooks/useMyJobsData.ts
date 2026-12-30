/**
 * Everything the My Jobs tab shows, loaded and kept fresh.
 *
 * The loaders, the realtime subscription and the hidden-bounty bookkeeping
 * moved here unchanged from the old Inbox (app/tabs/inbox-screen.tsx) so the
 * same records arrive the same way; the tab now derives jobs and offers from
 * them with lib/my-jobs/build-my-jobs instead of rendering a list per side.
 */
import { useFocusEffect } from 'expo-router'
import * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { BountyRequestWithDetails } from 'lib/services/bounty-request-service'
import { bountyRequestService } from 'lib/services/bounty-request-service'
import { bountyService } from 'lib/services/bounty-service'
import { cancellationService } from 'lib/services/cancellation-service'
import { disputeService } from 'lib/services/dispute-service'
import type { Bounty } from 'lib/services/database.types'
import type { BountyLifecycleInput } from 'lib/utils/bounty-lifecycle'
import { filterManagementBounties } from 'lib/utils/bounty-visibility'
import { bountyHoldsUnreleasedEscrow } from 'lib/utils/payment-architecture'
import { hideBountyForHunter, loadHunterHiddenBountyIds } from 'lib/utils/hunter-hidden-bounties'
import { buildMyJobs } from '../lib/my-jobs/build-my-jobs'
import { fetchLastPersonMessages } from '../lib/services/last-person-message'
import { fetchPublicNames } from '../lib/services/public-names'
import { fetchMyWithdrawnOffers, type WithdrawnOffer } from '../lib/services/withdrawn-offers'
import type { MyJobsModel } from '../lib/my-jobs/types'
import { useBountyStatusFilters } from './useBountyStatusFilters'
import { useConversations } from './useConversations'
import { inFilter, useRealtimeRefresh } from './useRealtimeRefresh'

/** Over: no dispute or cancellation can still be open on these. */
const PAST = new Set(['completed', 'cancelled', 'archived', 'deleted'])
const NO_WITHDRAWN: WithdrawnOffer[] = []

export interface MyJobsData extends MyJobsModel {
  /** Offers the viewer took back in the last 30 days, newest first (#1171). */
  withdrawnOffers: WithdrawnOffer[]
  /** Pending applications on the viewer's open bounties, by bounty id. */
  applicantsByBounty: Map<string, BountyRequestWithDetails[]>
  /** The viewer's posted bounties, as loaded (for edits and optimistic updates). */
  myBounties: Bounty[]
  setMyBounties: React.Dispatch<React.SetStateAction<Bounty[]>>
  /** True until both sides have loaded once. */
  loading: boolean
  refreshing: boolean
  error: string | null
  setError: (message: string | null) => void
  /** Pull-to-refresh and "Try again": reloads both sides and the conversations. */
  refresh: () => Promise<void>
  reloadPosted: () => Promise<void>
  reloadOffers: () => Promise<void>
  /**
   * Removes a bounty from this hunter's own list for good (persisted per user,
   * issue #779). Throws if the write fails, so callers can leave it in place.
   */
  hideForHunter: (bountyId: string | number) => Promise<void>
  /** Marks a bounty hidden locally after a service already persisted the hide. */
  markHiddenLocally: (bountyId: string | number) => void
  totalUnreadMessages: number
}

export function useMyJobsData(userId: string | undefined): MyJobsData {
  const [myBounties, setMyBounties] = useState<Bounty[]>([])
  const [hunterRequests, setHunterRequests] = useState<BountyRequestWithDetails[]>([])
  const [pendingApplications, setPendingApplications] = useState<BountyRequestWithDetails[]>([])
  const [withdrawn, setWithdrawn] = useState<WithdrawnOffer[]>([])
  const [loadingPosted, setLoadingPosted] = useState(true)
  const [loadingOffers, setLoadingOffers] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Bounty ids this hunter removed from their own list. Persisted per user so a
  // removal survives tab switches and restarts (issue #779).
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(new Set())

  const {
    totalUnreadCount,
    conversations,
    refresh: refreshConversations,
  } = useConversations()

  // Bumped to reload the per-bounty overlays (see below) on refresh and focus.
  const [overlayNonce, setOverlayNonce] = useState(0)
  const reloadOverlays = React.useCallback(() => setOverlayNonce((n) => n + 1), [])

  // ---- Loaders ----
  const loadPendingApplications = React.useCallback(async (bounties: Bounty[]) => {
    // Only open bounties take offers; once someone is chosen the rest close.
    const openIds = bounties.filter((b) => b.status === 'open').map((b) => String(b.id))
    if (openIds.length === 0) {
      setPendingApplications([])
      return
    }
    try {
      // Throws on failure, so a failed load keeps the offers already shown
      // instead of replacing them with an empty list.
      const requests = await bountyRequestService.getAllWithDetailsBatch(openIds, {
        status: 'pending',
        page: 1,
        pageSize: 200,
        throwOnError: true,
      })
      setPendingApplications(requests)
    } catch (e) {
      console.error('Error loading offers on your jobs:', e)
      setError("We couldn't load the offers on your jobs.")
    }
  }, [])

  // A burst of edits starts several reads of each list; only the newest of
  // each may land, or a slow early one would put old details back.
  const postedSeqRef = useRef(0)
  const offersSeqRef = useRef(0)
  // The newest read, so one that was overtaken resolves only once the list is
  // up to date: callers wait on it to know a job is, or isn't, there.
  const latestPostedReadRef = useRef<Promise<void> | null>(null)
  const readPosted = React.useCallback(async () => {
    const seq = ++postedSeqRef.current
    const overtaken = async () => {
      await latestPostedReadRef.current
    }
    if (!userId) {
      setMyBounties([])
      setPendingApplications([])
      setLoadingPosted(false)
      return
    }
    try {
      setError(null)
      // throwOnError: a failed load must surface as an error and keep the last
      // list, never read as "Nothing posted yet".
      const mine = await bountyService.getAll({ userId, limit: 200, throwOnError: true })
      if (seq !== postedSeqRef.current) return overtaken()
      // The shared lifecycle filter, re-applied on every load: it also drops
      // bounties this client just removed, so a query that raced the mutation
      // can't put them back (see lib/utils/bounty-visibility).
      const active = filterManagementBounties(mine)
      setMyBounties(active)
      await loadPendingApplications(active)
    } catch (e) {
      if (seq !== postedSeqRef.current) return overtaken()
      console.error('Error loading your posted jobs:', e)
      setError("We couldn't load your jobs.")
    } finally {
      if (seq === postedSeqRef.current) setLoadingPosted(false)
    }
  }, [userId, loadPendingApplications])
  const reloadPosted = React.useCallback(() => {
    const read = readPosted()
    latestPostedReadRef.current = read
    return read
  }, [readPosted])

  const reloadOffers = React.useCallback(async () => {
    const seq = ++offersSeqRef.current
    if (!userId) {
      setHunterRequests([])
      setWithdrawn([])
      setLoadingOffers(false)
      return
    }
    // Extra to the list: it never holds the list up, and a failed read keeps
    // what was shown.
    void fetchMyWithdrawnOffers().then((rows) => {
      if (rows && seq === offersSeqRef.current) setWithdrawn(rows)
    })
    try {
      setError(null)
      // Every status (pending, accepted, rejected) so closed offers can be listed.
      const requests = await bountyRequestService.getAllWithDetails({ userId, throwOnError: true })
      if (seq !== offersSeqRef.current) return
      const visible = new Set(
        filterManagementBounties(requests.map((r) => r?.bounty).filter((b): b is Bounty => !!b)).map((b) =>
          String(b.id)
        )
      )
      setHunterRequests(requests.filter((r) => r?.bounty && visible.has(String(r.bounty.id))))
    } catch (e) {
      if (seq !== offersSeqRef.current) return
      console.error('Error loading the work you offered to do:', e)
      setError("We couldn't load your jobs.")
    } finally {
      if (seq === offersSeqRef.current) setLoadingOffers(false)
    }
  }, [userId])

  const refresh = React.useCallback(async () => {
    setRefreshing(true)
    try {
      await Promise.all([reloadPosted(), reloadOffers(), refreshConversations().catch(() => null)])
      reloadOverlays()
    } finally {
      setRefreshing(false)
    }
  }, [reloadPosted, reloadOffers, refreshConversations, reloadOverlays])

  useEffect(() => {
    if (!userId) {
      setMyBounties([])
      setHunterRequests([])
      setPendingApplications([])
      setWithdrawn([])
      setLoadingPosted(false)
      setLoadingOffers(false)
      return
    }
    setLoadingPosted(true)
    setLoadingOffers(true)
    reloadPosted()
    reloadOffers()
  }, [userId, reloadPosted, reloadOffers])

  // Coming back from a job (where the user may have hired, sent work, paid…)
  // must not leave the tab showing the old state. The first focus is the
  // initial load above.
  const firstFocusRef = useRef(true)
  useFocusEffect(
    React.useCallback(() => {
      if (firstFocusRef.current) {
        firstFocusRef.current = false
        return
      }
      reloadPosted()
      reloadOffers()
      reloadOverlays()
      refreshConversations().catch(() => {})
    }, [reloadPosted, reloadOffers, refreshConversations, reloadOverlays])
  )

  useEffect(() => {
    let active = true
    if (!userId) {
      setHiddenIds(new Set())
      return
    }
    loadHunterHiddenBountyIds(userId).then((ids) => {
      if (active) setHiddenIds(ids)
    })
    return () => {
      active = false
    }
  }, [userId])

  // Live updates, one list-level channel per side. Posted: the viewer's own
  // jobs, and offers landing on the open ones. Offers: the viewer's own offers,
  // and the jobs behind them (the poster editing, cancelling or completing one
  // changes only the job's row).
  const myBountiesRef = useRef(myBounties)
  useEffect(() => {
    myBountiesRef.current = myBounties
  }, [myBounties])
  const openIdsKey = useMemo(
    () => myBounties.filter((b) => b.status === 'open').map((b) => String(b.id)).sort().join(','),
    [myBounties]
  )
  const openIdsFilter = inFilter('bounty_id', openIdsKey ? openIdsKey.split(',') : [])
  useRealtimeRefresh({
    topic: `my-jobs-offers:${userId}`,
    enabled: !!userId && !!openIdsFilter,
    watch: openIdsFilter ? [{ table: 'bounty_requests', filter: openIdsFilter }] : [],
    onChange: () => loadPendingApplications(myBountiesRef.current),
  })
  useRealtimeRefresh({
    topic: `my-jobs-posted:${userId}`,
    enabled: !!userId,
    watch: [{ table: 'bounties', filter: `poster_id=eq.${userId}` }],
    onChange: () => {
      reloadPosted()
      reloadOverlays()
    },
  })
  // Jobs still going first, so the filter's size limit only ever drops old ones.
  const offeredIdsKey = useMemo(() => {
    const live: string[] = []
    const past: string[] = []
    for (const r of hunterRequests) {
      if (r?.bounty) (PAST.has(String(r.bounty.status)) ? past : live).push(String(r.bounty.id))
    }
    return [...live.sort(), ...past.sort()].join(',')
  }, [hunterRequests])
  const offeredIdsFilter = inFilter('id', offeredIdsKey ? offeredIdsKey.split(',') : [])
  useRealtimeRefresh({
    topic: `my-jobs-mine:${userId}`,
    enabled: !!userId,
    watch: [
      { table: 'bounty_requests', filter: `hunter_id=eq.${userId}` },
      ...(offeredIdsFilter ? [{ table: 'bounties' as const, filter: offeredIdsFilter }] : []),
    ],
    onChange: () => {
      reloadOffers()
      reloadOverlays()
    },
  })

  // ---- Per-bounty state the list rows don't carry ----
  // Funding mode (for the money truth), open disputes and pending cancellation
  // requests, loaded in one batch per kind for every job on the tab — the list
  // equivalent of what each job's own screen loads (hooks/useBountyLifecycle).
  const [overlays, setOverlays] = useState<{
    fundingModes: Map<string, 'at_post' | 'at_accept'>
    disputed: Set<string>
    cancellations: Map<string, 'poster' | 'hunter'>
  }>(() => ({ fundingModes: new Map(), disputed: new Set(), cancellations: new Map() }))
  // Which id sets the overlays were read for (E2E-01): a disputed job must not
  // first paint as plain "working".
  const [overlaysLoadedKey, setOverlaysLoadedKey] = useState<string | null>(null)

  const postedIdsKey = useMemo(() => myBounties.map((b) => String(b.id)).sort().join(','), [myBounties])
  const liveIdsKey = useMemo(() => {
    const ids = new Set<string>()
    for (const b of myBounties) if (!PAST.has(String(b.status))) ids.add(String(b.id))
    for (const r of hunterRequests) {
      const b = r?.bounty
      if (b && r.status === 'accepted' && !PAST.has(String(b.status))) ids.add(String(b.id))
    }
    return Array.from(ids).sort().join(',')
  }, [myBounties, hunterRequests])

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    const posted = postedIdsKey ? postedIdsKey.split(',') : []
    const live = liveIdsKey ? liveIdsKey.split(',') : []
    Promise.all([
      bountyService.getFundingModes(posted),
      disputeService.getOpenDisputeBountyIds(live),
      cancellationService.getPendingCancellationsForBounties(live),
    ])
      .then(([fundingModes, disputed, cancellations]) => {
        if (!cancelled) setOverlays({ fundingModes, disputed, cancellations })
      })
      .catch(() => {
        // Each loader is best effort already; keep whatever was shown.
      })
      .finally(() => {
        if (!cancelled) setOverlaysLoadedKey(`${postedIdsKey}#${liveIdsKey}`)
      })
    return () => {
      cancelled = true
    }
  }, [userId, postedIdsKey, liveIdsKey, overlayNonce])

  const getLifecycleOverlay = React.useCallback(
    (b: Bounty): Partial<BountyLifecycleInput> => {
      const id = String(b.id)
      const requestedBy = overlays.cancellations.get(id) ?? null
      return {
        hasDispute: overlays.disputed.has(id),
        hasCancellationRequest: requestedBy !== null,
        cancellationRequestedByRole: requestedBy,
        paymentState: bountyHoldsUnreleasedEscrow(b) ? 'held' : 'released',
      }
    },
    [overlays]
  )

  // The posted bounties with their funding mode filled in.
  const postedWithFunding = useMemo(
    () =>
      myBounties.map((b) => {
        const mode = overlays.fundingModes.get(String(b.id))
        return mode && b.funding_mode !== mode ? { ...b, funding_mode: mode } : b
      }),
    [myBounties, overlays.fundingModes]
  )

  // ---- Derived ----
  const applicantsByBounty = useMemo(() => {
    const m = new Map<string, BountyRequestWithDetails[]>()
    for (const r of pendingApplications) {
      if (r.status !== 'pending') continue
      const key = String(r.bounty_id)
      const list = m.get(key)
      if (list) list.push(r)
      else m.set(key, [r])
    }
    return m
  }, [pendingApplications])

  const applicationCounts = useMemo(() => {
    const counts = new Map<string, number>()
    applicantsByBounty.forEach((list, key) => counts.set(key, list.length))
    return counts
  }, [applicantsByBounty])

  const hunterBounties = useMemo(() => {
    const map = new Map<string, Bounty>()
    for (const r of hunterRequests) {
      const b = r?.bounty
      if (b && !hiddenIds.has(String(b.id)) && !map.has(String(b.id))) map.set(String(b.id), b)
    }
    return Array.from(map.values())
  }, [hunterRequests, hiddenIds])

  // The shared lifecycle resolver (and the latest submission it depends on),
  // so the tab tells the same story as each job's own screen.
  const { getLifecycle, getLatestSubmission, submissionsReady } = useBountyStatusFilters({
    currentUserId: userId,
    myBounties,
    inProgressBounties: hunterBounties,
    hunterRequests,
    statusFilterInProgress: 'all',
    statusFilterMyPostings: 'all',
    applicationCounts,
    getLifecycleOverlay,
  })

  // When the helper was chosen on each posted job that's under way: the
  // accepted offer's accepted_at, for hired / working / silent (E2E-04/05).
  const hiredIdsKey = useMemo(
    () => myBounties.filter((b) => b.status === 'in_progress').map((b) => String(b.id)).sort().join(','),
    [myBounties]
  )
  const [hireTimes, setHireTimes] = useState<{ key: string | null; byBounty: Map<string, string | null> }>(() => ({
    key: null,
    byBounty: new Map(),
  }))
  useEffect(() => {
    let cancelled = false
    const ids = hiredIdsKey ? hiredIdsKey.split(',') : []
    if (!userId || ids.length === 0) {
      setHireTimes({ key: hiredIdsKey, byBounty: new Map() })
      return
    }
    bountyRequestService
      .getAllWithDetailsBatch(ids, { status: 'accepted', page: 1, pageSize: 200, throwOnError: true })
      .then((rows) => {
        if (cancelled) return
        const byBounty = new Map<string, string | null>()
        for (const r of rows ?? []) {
          byBounty.set(String(r.bounty_id), (r as { accepted_at?: string | null }).accepted_at ?? null)
        }
        setHireTimes({ key: hiredIdsKey, byBounty })
      })
      .catch(() => {
        // Unknown hire times: no card claims hired / working / silent
        // (hiredPhaseFromThread is null without one).
        if (!cancelled) setHireTimes({ key: hiredIdsKey, byBounty: new Map() })
      })
    return () => {
      cancelled = true
    }
  }, [userId, hiredIdsKey])
  const getHireTime = React.useCallback((bountyId: string) => hireTimes.byBounty.get(String(bountyId)) ?? null, [hireTimes])

  // The other person's public name on every job (E2E-13): the poster of the
  // work the viewer offered on or is doing, and the chosen helper on the
  // viewer's own jobs. Never bounties.username (it defaults to
  // '@user_unknown'). A failed read leaves names out, so cards say "the
  // poster" / "your helper" rather than a placeholder.
  const peopleIdsKey = useMemo(() => {
    const ids = new Set<string>()
    for (const r of hunterRequests) {
      const b = r?.bounty
      const id = b ? String(b.poster_id || b.user_id || '') : ''
      if (id) ids.add(id)
    }
    for (const b of myBounties) if (b.accepted_by) ids.add(String(b.accepted_by))
    return Array.from(ids).sort().join(',')
  }, [hunterRequests, myBounties])
  const [publicNames, setPublicNames] = useState<{ key: string | null; byId: Map<string, string> }>(() => ({
    key: null,
    byId: new Map(),
  }))
  useEffect(() => {
    let cancelled = false
    const ids = peopleIdsKey ? peopleIdsKey.split(',') : []
    if (!userId || ids.length === 0) {
      setPublicNames({ key: peopleIdsKey, byId: new Map() })
      return
    }
    fetchPublicNames(ids)
      .then((byId) => {
        if (!cancelled) setPublicNames({ key: peopleIdsKey, byId })
      })
      .catch(() => {
        if (!cancelled) setPublicNames({ key: peopleIdsKey, byId: new Map() })
      })
    return () => {
      cancelled = true
    }
  }, [userId, peopleIdsKey])

  // What a person last wrote in each conversation My Jobs quotes (the ones
  // with unread messages), so a quote is never the server's "Applied to this
  // bounty." (E2E-12). Re-read when one of them gets a new message.
  const quotedKey = useMemo(
    () =>
      conversations
        .filter((c) => (c.unread ?? 0) > 0)
        .map((c) => `${c.id}@${c.updatedAt ?? ''}`)
        .sort()
        .join(','),
    [conversations]
  )
  const [lastPersonMessages, setLastPersonMessages] = useState<{ key: string | null; byId: Map<string, string | null> }>(
    () => ({ key: null, byId: new Map() })
  )
  useEffect(() => {
    let cancelled = false
    const ids = quotedKey ? quotedKey.split(',').map((k) => k.slice(0, k.lastIndexOf('@'))) : []
    if (!userId || ids.length === 0) {
      setLastPersonMessages({ key: quotedKey, byId: new Map() })
      return
    }
    fetchLastPersonMessages(ids)
      .then((byId) => {
        if (!cancelled) setLastPersonMessages({ key: quotedKey, byId })
      })
      .catch(() => {
        if (!cancelled) setLastPersonMessages({ key: quotedKey, byId: new Map() })
      })
    return () => {
      cancelled = true
    }
  }, [userId, quotedKey])

  // First paint waits for every read a card's stage depends on: jobs, offers,
  // submissions, the dispute/cancellation overlays and the hire times. Until
  // then the tab shows its loader; afterwards refreshes keep the cards on screen.
  const inputsReady =
    !userId ||
    (!loadingPosted &&
      !loadingOffers &&
      submissionsReady &&
      overlaysLoadedKey === `${postedIdsKey}#${liveIdsKey}` &&
      hireTimes.key === hiredIdsKey &&
      publicNames.key === peopleIdsKey &&
      lastPersonMessages.key === quotedKey)
  const readyForRef = useRef<string | undefined | null>(null)
  if (inputsReady) readyForRef.current = userId ?? ''
  const ready = readyForRef.current === (userId ?? '')

  const model = useMemo<MyJobsModel>(() => {
    if (!userId || !ready) return { jobs: [], offers: [] }
    return buildMyJobs({
      viewerId: userId,
      postedBounties: postedWithFunding,
      hunterRequests,
      pendingApplicationsByBounty: applicantsByBounty,
      conversations,
      hiddenBountyIds: hiddenIds,
      getLifecycle,
      getOverlay: getLifecycleOverlay,
      getSubmission: getLatestSubmission,
      getHireTime,
      publicNames: publicNames.byId,
      lastPersonMessages: lastPersonMessages.byId,
    })
  }, [userId, ready, postedWithFunding, hunterRequests, applicantsByBounty, conversations, hiddenIds, getLifecycle, getLifecycleOverlay, getLatestSubmission, getHireTime, publicNames.byId, lastPersonMessages.byId])

  // An offer made again since is in the list itself.
  const withdrawnOffers = useMemo(() => {
    const offered = new Set(hunterRequests.map((r) => String(r?.bounty?.id ?? '')))
    return withdrawn.filter((w) => !offered.has(w.bountyId) && !hiddenIds.has(w.bountyId))
  }, [withdrawn, hunterRequests, hiddenIds])

  const markHiddenLocally = React.useCallback((bountyId: string | number) => {
    const key = String(bountyId)
    setHiddenIds((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
  }, [])

  const hideForHunter = React.useCallback(
    async (bountyId: string | number) => {
      await hideBountyForHunter(userId, bountyId)
      markHiddenLocally(bountyId)
    },
    [userId, markHiddenLocally]
  )

  return {
    ...model,
    withdrawnOffers: ready ? withdrawnOffers : NO_WITHDRAWN,
    applicantsByBounty,
    myBounties,
    setMyBounties,
    loading: !ready,
    refreshing,
    error,
    setError,
    refresh,
    reloadPosted,
    reloadOffers,
    hideForHunter,
    markHiddenLocally,
    totalUnreadMessages: totalUnreadCount,
  }
}
