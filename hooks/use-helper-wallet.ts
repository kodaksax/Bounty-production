/**
 * What the Wallet needs beyond the balance: the jobs Bounty is holding money
 * for on the signed-in helper's behalf, whether they have ever helped or
 * posted, and the job names behind each history row.
 *
 * Reads only rows the client can already read, with no new RPC:
 *  - bounties where accepted_by = the viewer (bounties_select_authenticated);
 *    money is held while the job is in progress (v1 escrows at hire, from the
 *    poster's ledger, so the helper's own row is the place to look). The same
 *    rule as bountyHoldsUnreleasedEscrow.
 *  - bounty_payments for the helper's v2 jobs
 *    (bounty_payments_select_participant): approved, but the transfer has not
 *    landed yet (release_pending). Still on the way, not yet ready. The job
 *    is normally still in_progress then: a paid bounty can't be completed
 *    until bounty_payments is 'released' (trg_bounties_a_paid_completion_guard).
 *    'captured' is a funded job nobody has released, not one being sent.
 *  - completion_submissions for those jobs (completion_submissions_select_hunter)
 *    for "waiting for approval".
 *  - public_profiles for the posters' names, as the job page does.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { completionService } from '../lib/services/completion-service';
import { getBountyPaymentStatuses } from '../lib/services/bounty-payments-service';
import { disputeService } from '../lib/services/dispute-service';
import { supabase } from '../lib/supabase';
import { bountyHoldsUnreleasedEscrow } from '../lib/utils/payment-architecture';
import type { HeldJobInput, HistoryJob } from '../lib/wallet/helper-wallet';
import type { WalletTransactionRecord } from '../lib/wallet-context';

interface BountyRow {
  id: string;
  title: string | null;
  amount: number | string | null;
  is_for_honor: boolean | null;
  status: string | null;
  payment_architecture_version: number | null;
  poster_id: string | null;
  user_id: string | null;
}

const BOUNTY_COLUMNS = 'id, title, amount, is_for_honor, status, payment_architecture_version, poster_id, user_id';

/** Held for the helper: chosen, in progress, paid, escrow not yet released or refunded. */
export function isHeldForHelper(row: Pick<BountyRow, 'status' | 'amount' | 'is_for_honor' | 'payment_architecture_version'>): boolean {
  if ((row.status ?? '').toLowerCase() !== 'in_progress') return false;
  return bountyHoldsUnreleasedEscrow({
    status: row.status,
    amount: row.amount == null ? null : Number(row.amount),
    is_for_honor: row.is_for_honor,
    payment_architecture_version: row.payment_architecture_version,
  });
}

/**
 * A v2 job whose release may have been sent but not landed: bounty_payments
 * says. In progress is the usual case (the completion guard waits for
 * 'released'); completed is kept for rows completed another way. (v1
 * releases in the same request that completes the job, and v3 settles in the
 * poster's approve call, so only v2 has this window.)
 */
export function mayBeReleasing(row: Pick<BountyRow, 'status' | 'amount' | 'is_for_honor' | 'payment_architecture_version'>): boolean {
  return (
    ['in_progress', 'completed'].includes((row.status ?? '').toLowerCase()) &&
    Number(row.payment_architecture_version) === 2 &&
    !row.is_for_honor &&
    Number(row.amount ?? 0) > 0
  );
}

const posterOf = (row: Pick<BountyRow, 'poster_id' | 'user_id'>) => row.poster_id ?? row.user_id ?? null;

export interface HelperWallet {
  heldJobs: HeldJobInput[];
  /** Ever chosen for a job, or paid for one. Null until loaded. */
  helperActivity: boolean | null;
  /** Ever posted a job. Null until loaded. */
  hasPosted: boolean | null;
  /** Job title and poster per bounty id, for the history rows. */
  historyJobs: Map<string, HistoryJob>;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

export function useHelperWallet(
  userId: string | null | undefined,
  transactions: WalletTransactionRecord[]
): HelperWallet {
  const [doing, setDoing] = useState<BountyRow[] | null>(null);
  const [hasPosted, setHasPosted] = useState<boolean | null>(null);
  const [submissionStatus, setSubmissionStatus] = useState<Map<string, string>>(new Map());
  const [historyBounties, setHistoryBounties] = useState<Map<string, BountyRow>>(new Map());
  const [names, setNames] = useState<Map<string, string>>(new Map());
  // Held jobs with an open problem report: the money's outcome is Bounty's to
  // decide, so they are not "on the way" (#1037 review).
  const [disputedIds, setDisputedIds] = useState<Set<string>>(new Set());
  // Approved v2 jobs whose transfer hasn't landed (bounty_payments release_pending).
  const [releasingIds, setReleasingIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const historyIds = useMemo(
    () =>
      Array.from(
        new Set(transactions.map((tx) => (tx.details.bounty_id != null ? String(tx.details.bounty_id) : '')).filter(Boolean))
      ).sort(),
    [transactions]
  );
  const historyKey = historyIds.join(',');

  const loadNames = useCallback(async (posterIds: string[]) => {
    const ids = Array.from(new Set(posterIds.filter(Boolean)));
    if (ids.length === 0) return new Map<string, string>();
    const { data, error: e } = await supabase.from('public_profiles').select('id, username').in('id', ids);
    if (e) throw new Error(e.message);
    return new Map<string, string>((data ?? []).filter((p: any) => p?.username).map((p: any) => [String(p.id), String(p.username)]));
  }, []);

  const reload = useCallback(async () => {
    if (!userId) {
      setLoading(false);
      return;
    }
    try {
      const [doingRes, postedRes, historyRes] = await Promise.all([
        // Newest first, so the cap drops old finished jobs, never a current one.
        supabase.from('bounties').select(BOUNTY_COLUMNS).eq('accepted_by', userId).order('created_at', { ascending: false }).limit(200),
        supabase.from('bounties').select('id', { count: 'exact', head: true }).or(`poster_id.eq.${userId},user_id.eq.${userId}`),
        historyIds.length > 0
          ? supabase.from('bounties').select(BOUNTY_COLUMNS).in('id', historyIds)
          : Promise.resolve({ data: [] as BountyRow[], error: null }),
      ]);
      if (doingRes.error) throw new Error(doingRes.error.message);
      if (postedRes.error) throw new Error(postedRes.error.message);
      const doingRows = (doingRes.data ?? []) as BountyRow[];
      // History names are a nicety: a failed read falls back to the row's own text.
      const historyRows = historyRes.error ? [] : ((historyRes.data ?? []) as BountyRow[]);

      const releasingCandidates = doingRows.filter(mayBeReleasing);
      const releasing = new Set<string>();
      if (releasingCandidates.length > 0) {
        // A failed read leaves them as they were (in progress stays held, by
        // its submission) rather than failing the Wallet.
        const statuses = await getBountyPaymentStatuses(releasingCandidates.map((b) => String(b.id))).catch(
          () => new Map<string, string>()
        );
        for (const [id, status] of statuses) if (status === 'release_pending') releasing.add(id);
      }
      const held = doingRows.filter((b) => isHeldForHelper(b) || releasing.has(String(b.id)));
      const [subs, nameMap, disputed] = await Promise.all([
        held.length > 0
          ? completionService.getLatestSubmissionsForBounties(held.map((b) => String(b.id)))
          : Promise.resolve(new Map()),
        loadNames([...held, ...historyRows].map(posterOf).filter((x): x is string => !!x)).catch(() => new Map<string, string>()),
        // Never throws: a failed read returns an empty set (the jobs stay listed).
        held.length > 0
          ? disputeService.getOpenDisputeBountyIds(held.map((b) => String(b.id)))
          : Promise.resolve(new Set<string>()),
      ]);
      if (!mounted.current) return;
      setDisputedIds(disputed);
      setReleasingIds(releasing);
      setDoing(doingRows);
      setHasPosted((postedRes.count ?? 0) > 0);
      setSubmissionStatus(new Map(Array.from(subs.entries()).map(([k, v]: [string, any]) => [k, String(v?.status ?? '')])));
      setHistoryBounties(new Map(historyRows.map((b) => [String(b.id), b])));
      setNames(nameMap);
      setError(null);
    } catch (e) {
      console.error('[use-helper-wallet] load failed', e);
      if (mounted.current) setError("We couldn't load your jobs.");
    } finally {
      if (mounted.current) setLoading(false);
    }
    // historyKey stands in for historyIds (same ids, stable string).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, historyKey, loadNames]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const heldJobs = useMemo<HeldJobInput[]>(
    () =>
      (doing ?? [])
        .filter((b) => (isHeldForHelper(b) || releasingIds.has(String(b.id))) && !disputedIds.has(String(b.id)))
        .map((b) => {
          const poster = posterOf(b);
          return {
            id: String(b.id),
            title: b.title,
            amount: b.amount == null ? null : Number(b.amount),
            posterName: poster ? names.get(poster) ?? null : null,
            submissionStatus: submissionStatus.get(String(b.id)) ?? null,
            releasing: releasingIds.has(String(b.id)),
          };
        }),
    [doing, names, submissionStatus, disputedIds, releasingIds]
  );

  const historyJobs = useMemo(() => {
    const map = new Map<string, HistoryJob>();
    for (const [id, b] of historyBounties) {
      const poster = posterOf(b);
      map.set(id, { title: b.title, posterName: poster ? names.get(poster) ?? null : null });
    }
    return map;
  }, [historyBounties, names]);

  const paidAsHelper = transactions.some((tx) => (tx.type === 'release' || tx.type === 'bounty_received') && tx.amount > 0);
  const helperActivity = doing == null ? null : doing.length > 0 || paidAsHelper;

  return { heldJobs, helperActivity, hasPosted, historyJobs, loading, error, reload };
}
