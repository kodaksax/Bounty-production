// lib/admin/userOverviewClient.ts — one person's whole history for
// /admin/user/[id] (UX-08) and the filterable People list (UX-14).
//
//   admin_user_overview(id)   person, risk, as poster, as helper, earnings by
//                             release, trust, disputes, comms, money. Each
//                             section is either data or {unavailable, error}.
//   admin_people(filters)     the People list: posters/helpers, active in N
//                             days (last_session_at), ID state, status,
//                             external/internal/deleted, sort by last active.
//   admin-profiles payoutReadiness
//                             live Stripe read of the connected account.
//
// Parsing is defensive: a missing or malformed section becomes
// { ok: false } so the page shows "couldn't check <source>", never 0.
import { supabase } from '../supabase';
import { deriveVerificationStatus } from '../utils/verification-badges';

/* ───────────────────────────── Section wrapper ───────────────────────────── */

export type Section<T> = { ok: true; data: T } | { ok: false; error: string };

type Raw = Record<string, any>;

const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isObj) : []);

/** A section the server marked unavailable, or that isn't there at all. */
export function section<T>(raw: unknown, map: (r: Raw) => T): Section<T> {
  if (!isObj(raw)) return { ok: false, error: 'not returned' };
  if (raw.unavailable === true) return { ok: false, error: str(raw.error) ?? 'read failed' };
  try {
    return { ok: true, data: map(raw) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'could not read' };
  }
}

/* ──────────────────────────────── Delivery ───────────────────────────────── */

export type DeliveryState =
  | 'missing'
  | 'in_app_only'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'sent_push_failed'
  | 'failed'
  | string;

export interface NoticeDelivery {
  state: DeliveryState;
  seen: boolean | null;
  notifiedAt: string | null;
  pushReceipt: string | null;
  pushError: string | null;
  emailFallback: string | null;
  lastError: string | null;
}

export function parseDelivery(raw: unknown): NoticeDelivery | null {
  if (!isObj(raw)) return null;
  return {
    state: str(raw.state) ?? 'missing',
    seen: typeof raw.seen === 'boolean' ? raw.seen : null,
    notifiedAt: str(raw.notified_at),
    pushReceipt: str(raw.push_receipt),
    pushError: str(raw.push_receipt_error) ?? str(raw.push_error),
    emailFallback: str(raw.email_fallback),
    lastError: str(raw.last_error),
  };
}

/** One line an operator can read: did the person get told? */
export function deliveryText(d: NoticeDelivery | null): { text: string; tone: 'success' | 'warning' | 'error' | 'info' } {
  if (!d) return { text: "Couldn't check delivery", tone: 'warning' };
  const seen = d.seen ? ' · seen in the app' : '';
  switch (d.state) {
    case 'missing':
      return { text: 'Not sent: no notice was written', tone: 'error' };
    case 'in_app_only':
      return { text: `In the app only, no push or email${seen}`, tone: 'warning' };
    case 'queued':
      return { text: `Waiting to send${seen}`, tone: 'info' };
    case 'sending':
      return { text: `Sending${seen}`, tone: 'info' };
    case 'failed':
      return { text: `Push and email failed${d.lastError ? ` (${d.lastError})` : ''}${seen}`, tone: 'error' };
    case 'sent_push_failed':
      return {
        text: `Push failed${d.pushError ? ` (${d.pushError})` : ''}${d.emailFallback ? `, email ${d.emailFallback}` : ''}${seen}`,
        tone: 'warning',
      };
    case 'sent':
      if (d.pushReceipt && d.pushReceipt !== 'ok' && d.pushReceipt !== 'pending') {
        return {
          text: `Sent, phone refused it${d.pushError ? ` (${d.pushError})` : ''}${d.emailFallback ? `, email ${d.emailFallback}` : ''}${seen}`,
          tone: 'warning',
        };
      }
      return { text: `Delivered${d.pushReceipt === 'ok' ? ' to their phone' : ''}${seen}`, tone: 'success' };
    default:
      return { text: `${d.state}${seen}`, tone: 'info' };
  }
}

/* ───────────────────────────────── Overview ──────────────────────────────── */

export type PersonClass = 'external' | 'internal' | 'deleted';
export type IdState = 'verified' | 'pending' | 'needs_input' | 'rejected' | 'none';

export interface IdCheck {
  stripeIdentityStatus: string | null;
  idVerificationStatus: string | null;
  idRejectionReason: string | null;
  phoneVerified: boolean;
  ageVerified: boolean;
  emailConfirmed: boolean;
  /** The app's own badge rule (deriveVerificationStatus). */
  verification: 'unverified' | 'pending' | 'verified' | 'trusted';
  idState: IdState;
}

export interface Person {
  id: string;
  username: string;
  displayName: string | null;
  email: string | null;
  accountStatus: 'active' | 'suspended' | 'banned' | string;
  isInternal: boolean;
  personClass: PersonClass;
  primaryRole: string | null;
  roles: { admin: boolean; poster: boolean; helper: boolean };
  createdAt: string | null;
  lastSessionAt: string | null;
  bannedUntil: string | null;
  deletedAt: string | null;
  restriction: { restricted: boolean; reason: string | null; at: string | null };
  idCheck: IdCheck;
}

export interface Radar {
  ok: boolean;
  error?: string;
  worstLevel: string;
  charges: number;
  blocked: number;
  hasHistory: boolean;
}

export interface Risk {
  riskLevel: string | null;
  riskScore: number | null;
  cancellationCount: number;
  radar: Radar;
}

export interface JobRow {
  id: string;
  title: string;
  status: string;
  amount: number | null;
  isForHonor: boolean;
  createdAt: string | null;
  offers: number;
  pendingOffers: number;
}

export interface PosterSide {
  jobs: { total: number; open: number; inProgress: number; completed: number; cancelled: number; test: number; recent: JobRow[] };
  offersReceived: {
    total: number;
    pending: number;
    accepted: number;
    declinedOrClosed: number;
    neverOpened: number;
    oldestPendingAt: string | null;
    oldestPendingBountyId: string | null;
  };
  funding: { v1EscrowFunded: number; v2Payments: number; v2Captured: number; v3Funded: number; heldNow: number; jobsHolding: number };
}

export interface OfferRow {
  id: string;
  bountyId: string;
  title: string | null;
  status: string;
  rejectionSource: string | null;
  offeredAt: string | null;
  hired: boolean;
}

export interface WithdrawalRow {
  id: string;
  amount: number;
  status: string;
  createdAt: string | null;
  payoutMethod: string | null;
}

export interface HelperSide {
  offers: { total: number; pending: number; accepted: number; declined: number; expiredOrClosed: number; lastAt: string | null; recent: OfferRow[] };
  hires: { total: number; inProgress: number; completed: number; recent: { id: string; title: string; status: string; amount: number | null; createdAt: string | null }[] };
  submissions: { total: number; pending: number; approved: number; revisionRequested: number; rejected: number; lastAt: string | null };
  ratings: {
    received: number;
    receivedHidden: number;
    average: number | null;
    given: number;
    recent: { id: string; rating: number; comment: string | null; createdAt: string | null; hidden: boolean; bountyId: string | null }[];
  };
  withdrawals: { total: number; completed: number; completedAmount: number; pending: number; failed: number; recent: WithdrawalRow[] };
  payoutCached: { connectAccountId: string | null; payoutsEnabled: boolean | null; payoutFailedAt: string | null; payoutFailureCode: string | null };
}

export interface ReleaseRow {
  rail: 'v1' | 'v2' | 'v3' | string;
  ref: string;
  bountyId: string | null;
  title: string | null;
  net: number | null;
  fee: number | null;
  at: string | null;
}

export interface Earnings {
  /** null when a release has no recorded amount: show "—", never a made-up sum. */
  total: number | null;
  count: number;
  missingAmounts: number;
  releases: ReleaseRow[];
}

export interface WarningRow {
  id: string;
  violationType: string;
  message: string | null;
  createdAt: string | null;
  adminName: string | null;
  bountyId: string | null;
  delivery: NoticeDelivery | null;
  /** Set when an admin revoked it (admin_revoke_warning, 20261211150500). Revoked warnings stay listed. */
  revokedAt: string | null;
  revokeReason: string | null;
  revokedByName: string | null;
}

export interface BlockRow {
  userId: string;
  username: string | null;
  createdAt: string | null;
}

export interface ReportRow {
  id: string;
  about: string;
  contentId: string | null;
  reason: string | null;
  details: string | null;
  status: string | null;
  createdAt: string | null;
}

export interface AdminActionRow {
  id: string;
  actionType: string;
  reason: string | null;
  result: string | null;
  amount: number | null;
  adminName: string | null;
  newStatus: string | null;
  createdAt: string | null;
  delivery: NoticeDelivery | null;
}

export interface Trust {
  reportsAgainst: { total: number; open: number; recent: ReportRow[] };
  reportsFiled: { total: number; recent: ReportRow[] };
  warnings: WarningRow[];
  blocks: { byThem: BlockRow[]; ofThem: BlockRow[] };
  adminActions: { total: number; recent: AdminActionRow[] };
  moderationOnTheirJobs: number;
}

export interface Disputes {
  total: number;
  open: number;
  recent: { id: string; bountyId: string | null; status: string; openedByThem: boolean; createdAt: string | null }[];
}

export interface Comms {
  conversations: number;
  messagesSent: number;
  lastMessageAt: string | null;
  notifications: { total: number; unread: number; lastAt: string | null };
  pushTokens: { total: number; enabled: number };
  deliveryProblems: {
    failedOutbox30d: number;
    pushErrors30d: number;
    emailFallbacks30d: number;
    recent: { kind: string; type: string | null; status: string | null; error: string | null; fallback: string | null; at: string | null }[];
  };
  support: {
    tickets: { id: string; status: string | null; channel: string | null; createdAt: string | null; lastTeamReplyAt: string | null }[];
    cases: { id: string; status: string | null; kind: string | null; summary: string | null; createdAt: string | null }[];
    emailRequests: number;
  };
}

export interface MoneyTx {
  id: string;
  type: string;
  amount: number;
  status: string;
  bountyId: string | null;
  description: string | null;
  platformFee: number | null;
  createdAt: string | null;
}

export interface Money {
  balance: number;
  withdrawableBalance: number | null;
  balanceOnHold: number;
  balanceFrozen: boolean;
  spent: number;
  transactionCount: number;
  adjustments: number;
  recent: MoneyTx[];
}

export interface NudgeableJob {
  bountyId: string;
  title: string;
  status: string;
  role: 'poster' | 'helper';
}

export interface UserOverview {
  found: true;
  generatedAt: string | null;
  person: Section<Person>;
  risk: Section<Risk>;
  poster: Section<PosterSide>;
  helper: Section<HelperSide>;
  earnings: Section<Earnings>;
  nudgeableJobs: Section<NudgeableJob[]>;
  trust: Section<Trust>;
  disputes: Section<Disputes>;
  comms: Section<Comms>;
  money: Section<Money>;
}

export type OverviewResult = UserOverview | { found: false; authAccount: boolean };

export function idStateOf(stripeIdentity: string | null, legacy: string | null): IdState {
  if (stripeIdentity === 'verified' || legacy === 'verified') return 'verified';
  if (stripeIdentity === 'processing' || legacy === 'pending') return 'pending';
  if (stripeIdentity === 'requires_input') return 'needs_input';
  if (legacy === 'rejected') return 'rejected';
  return 'none';
}

function mapPerson(r: Raw): Person {
  const id = isObj(r.id_check) ? r.id_check : {};
  const stripeIdentity = str(id.stripe_identity_status);
  const legacy = str(id.id_verification_status);
  const roles = isObj(r.roles) ? r.roles : {};
  const restriction = isObj(r.restriction) ? r.restriction : {};
  const klass = str(r.class);
  return {
    id: String(r.id),
    username: str(r.username) ?? 'Unknown',
    displayName: str(r.display_name),
    email: str(r.email),
    accountStatus: str(r.account_status) ?? 'active',
    isInternal: r.is_internal === true,
    personClass: klass === 'internal' || klass === 'deleted' ? klass : 'external',
    primaryRole: str(r.primary_role),
    roles: { admin: roles.admin === true, poster: roles.poster === true, helper: roles.helper === true },
    createdAt: str(r.created_at),
    lastSessionAt: str(r.last_session_at),
    bannedUntil: str(r.banned_until),
    deletedAt: str(r.deleted_at),
    restriction: { restricted: restriction.restricted === true, reason: str(restriction.reason), at: str(restriction.at) },
    idCheck: {
      stripeIdentityStatus: stripeIdentity,
      idVerificationStatus: legacy,
      idRejectionReason: str(id.id_rejection_reason),
      phoneVerified: id.phone_verified === true,
      ageVerified: id.age_verified === true,
      emailConfirmed: id.email_confirmed === true,
      verification: deriveVerificationStatus({
        email_confirmed: id.email_confirmed === true,
        phone_verified: id.phone_verified === true,
        stripe_identity_status: (stripeIdentity ?? undefined) as any,
        id_verification_status: (legacy ?? undefined) as any,
        age_verified: id.age_verified === true,
        username: str(id.username),
        display_name: str(id.display_name),
        avatar_url: str(id.avatar),
        bio: str(id.about),
      }),
      idState: idStateOf(stripeIdentity, legacy),
    },
  };
}

function mapRisk(r: Raw): Risk {
  const radarRaw = r.radar;
  let radar: Radar;
  if (!isObj(radarRaw) || radarRaw.unavailable === true) {
    radar = {
      ok: false,
      error: isObj(radarRaw) ? str(radarRaw.error) ?? 'read failed' : 'not returned',
      worstLevel: 'unknown',
      charges: 0,
      blocked: 0,
      hasHistory: false,
    };
  } else {
    const s = isObj(radarRaw.summary) ? radarRaw.summary : {};
    radar = {
      ok: true,
      worstLevel: str(s.worst_level) ?? 'unknown',
      charges: num(s.charges),
      blocked: num(s.blocked),
      hasHistory: s.has_history === true,
    };
  }
  return {
    riskLevel: str(r.risk_level),
    riskScore: numOrNull(r.risk_score),
    cancellationCount: num(r.cancellation_count),
    radar,
  };
}

function mapPoster(r: Raw): PosterSide {
  const j = isObj(r.jobs) ? r.jobs : {};
  const o = isObj(r.offers_received) ? r.offers_received : {};
  const f = isObj(r.funding) ? r.funding : {};
  return {
    jobs: {
      total: num(j.total),
      open: num(j.open),
      inProgress: num(j.in_progress),
      completed: num(j.completed),
      cancelled: num(j.cancelled),
      test: num(j.test),
      recent: arr(j.recent).map((x) => ({
        id: String(x.id),
        title: str(x.title) ?? 'Untitled job',
        status: str(x.status) ?? 'unknown',
        amount: numOrNull(x.amount),
        isForHonor: x.is_for_honor === true,
        createdAt: str(x.created_at),
        offers: num(x.offers),
        pendingOffers: num(x.pending_offers),
      })),
    },
    offersReceived: {
      total: num(o.total),
      pending: num(o.pending),
      accepted: num(o.accepted),
      declinedOrClosed: num(o.declined_or_closed),
      neverOpened: num(o.never_opened),
      oldestPendingAt: str(o.oldest_pending_at),
      oldestPendingBountyId: str(o.oldest_pending_bounty_id),
    },
    funding: {
      v1EscrowFunded: num(f.v1_escrow_funded),
      v2Payments: num(f.v2_payments),
      v2Captured: num(f.v2_captured),
      v3Funded: num(f.v3_funded),
      heldNow: num(f.held_now),
      jobsHolding: num(f.jobs_holding),
    },
  };
}

function mapHelper(r: Raw): HelperSide {
  const o = isObj(r.offers) ? r.offers : {};
  const h = isObj(r.hires) ? r.hires : {};
  const s = isObj(r.submissions) ? r.submissions : {};
  const rt = isObj(r.ratings) ? r.ratings : {};
  const w = isObj(r.withdrawals) ? r.withdrawals : {};
  const p = isObj(r.payout_cached) ? r.payout_cached : {};
  return {
    offers: {
      total: num(o.total),
      pending: num(o.pending),
      accepted: num(o.accepted),
      declined: num(o.declined),
      expiredOrClosed: num(o.expired_or_closed),
      lastAt: str(o.last_at),
      recent: arr(o.recent).map((x) => ({
        id: String(x.id),
        bountyId: String(x.bounty_id),
        title: str(x.title),
        status: str(x.status) ?? 'unknown',
        rejectionSource: str(x.rejection_source),
        offeredAt: str(x.offered_at),
        hired: x.hired === true,
      })),
    },
    hires: {
      total: num(h.total),
      inProgress: num(h.in_progress),
      completed: num(h.completed),
      recent: arr(h.recent).map((x) => ({
        id: String(x.id),
        title: str(x.title) ?? 'Untitled job',
        status: str(x.status) ?? 'unknown',
        amount: numOrNull(x.amount),
        createdAt: str(x.created_at),
      })),
    },
    submissions: {
      total: num(s.total),
      pending: num(s.pending),
      approved: num(s.approved),
      revisionRequested: num(s.revision_requested),
      rejected: num(s.rejected),
      lastAt: str(s.last_at),
    },
    ratings: {
      received: num(rt.received),
      receivedHidden: num(rt.received_hidden),
      average: numOrNull(rt.average),
      given: num(rt.given),
      recent: arr(rt.recent).map((x) => ({
        id: String(x.id),
        rating: num(x.rating),
        comment: str(x.comment),
        createdAt: str(x.created_at),
        hidden: x.hidden === true,
        bountyId: str(x.bounty_id),
      })),
    },
    withdrawals: {
      total: num(w.total),
      completed: num(w.completed),
      completedAmount: num(w.completed_amount),
      pending: num(w.pending),
      failed: num(w.failed),
      recent: arr(w.recent).map((x) => ({
        id: String(x.id),
        amount: num(x.amount),
        status: str(x.status) ?? 'unknown',
        createdAt: str(x.created_at),
        payoutMethod: str(x.payout_method),
      })),
    },
    payoutCached: {
      connectAccountId: str(p.connect_account_id),
      payoutsEnabled: typeof p.payouts_enabled === 'boolean' ? p.payouts_enabled : null,
      payoutFailedAt: str(p.payout_failed_at),
      payoutFailureCode: str(p.payout_failure_code),
    },
  };
}

function mapEarnings(r: Raw): Earnings {
  return {
    total: numOrNull(r.total),
    count: num(r.count),
    missingAmounts: num(r.missing_amounts),
    releases: arr(r.releases).map((x) => ({
      rail: str(x.rail) ?? '?',
      ref: String(x.ref),
      bountyId: str(x.bounty_id),
      title: str(x.title),
      net: numOrNull(x.net),
      fee: numOrNull(x.fee),
      at: str(x.at),
    })),
  };
}

const mapReport = (x: Raw): ReportRow => ({
  id: String(x.id),
  about: str(x.about) ?? 'other',
  contentId: str(x.content_id),
  reason: str(x.reason),
  details: str(x.details),
  status: str(x.status),
  createdAt: str(x.created_at),
});

const mapBlock = (x: Raw): BlockRow => ({
  userId: String(x.user_id),
  username: str(x.username),
  createdAt: str(x.created_at),
});

function mapTrust(r: Raw): Trust {
  const ra = isObj(r.reports_against) ? r.reports_against : {};
  const rf = isObj(r.reports_filed) ? r.reports_filed : {};
  const b = isObj(r.blocks) ? r.blocks : {};
  const aa = isObj(r.admin_actions) ? r.admin_actions : {};
  return {
    reportsAgainst: { total: num(ra.total), open: num(ra.open), recent: arr(ra.recent).map(mapReport) },
    reportsFiled: { total: num(rf.total), recent: arr(rf.recent).map(mapReport) },
    warnings: arr(r.warnings).map((x) => ({
      id: String(x.id),
      violationType: str(x.violation_type) ?? 'other',
      message: str(x.message),
      createdAt: str(x.created_at),
      adminName: str(x.admin_name),
      bountyId: str(x.bounty_id),
      delivery: parseDelivery(x.delivery),
      revokedAt: str(x.revoked_at),
      revokeReason: str(x.revoke_reason),
      revokedByName: str(x.revoked_by_name),
    })),
    blocks: { byThem: arr(b.by_them).map(mapBlock), ofThem: arr(b.of_them).map(mapBlock) },
    adminActions: {
      total: num(aa.total),
      recent: arr(aa.recent).map((x) => ({
        id: String(x.id),
        actionType: str(x.action_type) ?? 'unknown',
        reason: str(x.reason),
        result: str(x.result),
        amount: numOrNull(x.amount),
        adminName: str(x.admin_name),
        newStatus: isObj(x.metadata) ? str(x.metadata.new_status) : null,
        createdAt: str(x.created_at),
        delivery: x.delivery == null ? null : parseDelivery(x.delivery),
      })),
    },
    moderationOnTheirJobs: num(r.moderation_on_their_jobs),
  };
}

function mapDisputes(r: Raw): Disputes {
  return {
    total: num(r.total),
    open: num(r.open),
    recent: arr(r.recent).map((x) => ({
      id: String(x.id),
      bountyId: str(x.bounty_id),
      status: str(x.status) ?? 'unknown',
      openedByThem: x.opened_by_them === true,
      createdAt: str(x.created_at),
    })),
  };
}

function mapComms(r: Raw): Comms {
  const n = isObj(r.notifications) ? r.notifications : {};
  const t = isObj(r.push_tokens) ? r.push_tokens : {};
  const d = isObj(r.delivery_problems) ? r.delivery_problems : {};
  const s = isObj(r.support) ? r.support : {};
  return {
    conversations: num(r.conversations),
    messagesSent: num(r.messages_sent),
    lastMessageAt: str(r.last_message_at),
    notifications: { total: num(n.total), unread: num(n.unread), lastAt: str(n.last_at) },
    pushTokens: { total: num(t.total), enabled: num(t.enabled) },
    deliveryProblems: {
      failedOutbox30d: num(d.failed_outbox_30d),
      pushErrors30d: num(d.push_errors_30d),
      emailFallbacks30d: num(d.email_fallbacks_30d),
      recent: arr(d.recent).map((x) => ({
        kind: str(x.kind) ?? 'other',
        type: str(x.type),
        status: str(x.status),
        error: str(x.error),
        fallback: str(x.fallback),
        at: str(x.at),
      })),
    },
    support: {
      tickets: arr(s.tickets).map((x) => ({
        id: String(x.id),
        status: str(x.status),
        channel: str(x.channel),
        createdAt: str(x.created_at),
        lastTeamReplyAt: str(x.last_team_reply_at),
      })),
      cases: arr(s.cases).map((x) => ({
        id: String(x.id),
        status: str(x.status),
        kind: str(x.kind),
        summary: str(x.summary),
        createdAt: str(x.created_at),
      })),
      emailRequests: num(s.email_requests),
    },
  };
}

function mapMoney(r: Raw): Money {
  return {
    balance: num(r.balance),
    withdrawableBalance: numOrNull(r.withdrawable_balance),
    balanceOnHold: num(r.balance_on_hold),
    balanceFrozen: r.balance_frozen === true,
    spent: num(r.spent),
    transactionCount: num(r.transaction_count),
    adjustments: num(r.adjustments),
    recent: arr(r.recent).map((x) => ({
      id: String(x.id),
      type: str(x.type) ?? 'unknown',
      amount: num(x.amount),
      status: str(x.status) ?? 'unknown',
      bountyId: str(x.bounty_id),
      description: str(x.description),
      platformFee: numOrNull(x.platform_fee),
      createdAt: str(x.created_at),
    })),
  };
}

export function parseUserOverview(raw: unknown): OverviewResult {
  if (!isObj(raw)) throw new Error('admin_user_overview returned nothing');
  if (raw.found !== true) return { found: false, authAccount: raw.auth_account === true };
  const jobs: Section<NudgeableJob[]> = Array.isArray(raw.nudgeable_jobs)
    ? {
        ok: true,
        data: arr(raw.nudgeable_jobs).map((x) => ({
          bountyId: String(x.bounty_id),
          title: str(x.title) ?? 'Untitled job',
          status: str(x.status) ?? 'unknown',
          role: x.role === 'helper' ? 'helper' : 'poster',
        })),
      }
    : section(raw.nudgeable_jobs, () => []);
  return {
    found: true,
    generatedAt: str(raw.generated_at),
    person: section(raw.person, mapPerson),
    risk: section(raw.risk, mapRisk),
    poster: section(raw.poster, mapPoster),
    helper: section(raw.helper, mapHelper),
    earnings: section(raw.earnings, mapEarnings),
    nudgeableJobs: jobs,
    trust: section(raw.trust, mapTrust),
    disputes: section(raw.disputes, mapDisputes),
    comms: section(raw.comms, mapComms),
    money: section(raw.money, mapMoney),
  };
}

/** The user page's tabs, in order. */
export const USER_TABS = ['poster', 'helper', 'trust', 'comms', 'money'] as const;
export type UserTab = (typeof USER_TABS)[number];

/** Opens on the side they actually use: helper-only people land on As helper. */
export function defaultTab(person: Pick<Person, 'roles'> | null): UserTab {
  if (person && person.roles.helper && !person.roles.poster) return 'helper';
  return 'poster';
}

/* ───────────────────────────────── People list ───────────────────────────── */

export type PeopleRole = 'all' | 'posters' | 'helpers';
export type PeopleClass = 'external' | 'internal' | 'deleted' | 'all';
export type PeopleIdState = 'all' | IdState;
export type PeopleStatus = 'all' | 'active' | 'suspended' | 'banned';
export type PeopleSort = 'last_active' | 'created';

export interface PeopleFilters {
  search?: string;
  status?: PeopleStatus;
  role?: PeopleRole;
  /** Only people whose last session is within this many days. */
  activeDays?: number | null;
  idState?: PeopleIdState;
  /** Defaults to external: internal and deleted accounts are opt-in. */
  personClass?: PeopleClass;
  sort?: PeopleSort;
}

export interface PersonRow {
  id: string;
  username: string;
  displayName: string | null;
  email: string | null;
  accountStatus: string;
  isInternal: boolean;
  personClass: PersonClass;
  createdAt: string | null;
  lastSessionAt: string | null;
  idState: IdState;
  stripeIdentityStatus: string | null;
  balance: number;
  balanceFrozen: boolean;
  posted: number;
  offers: number;
  hires: number;
  completedAsHelper: number;
}

/** The RPC's argument object for a set of filters (tested). */
export function peopleArgs(filters: PeopleFilters & { page?: number; pageSize?: number }) {
  const pageSize = Math.max(1, Math.min(filters.pageSize ?? 25, 200));
  const page = Math.max(0, filters.page ?? 0);
  const search = filters.search?.trim();
  return {
    p_search: search ? search.slice(0, 120) : null,
    p_status: filters.status ?? 'all',
    p_role: filters.role ?? 'all',
    p_active_days: filters.activeDays && filters.activeDays > 0 ? Math.floor(filters.activeDays) : null,
    p_id_state: filters.idState ?? 'all',
    p_class: filters.personClass ?? 'external',
    p_sort: filters.sort ?? 'last_active',
    p_limit: pageSize,
    p_offset: page * pageSize,
  };
}

export function parsePeople(raw: unknown): { items: PersonRow[]; total: number } {
  if (!isObj(raw)) throw new Error('admin_people returned nothing');
  const items = arr(raw.items).map((x) => {
    const klass = str(x.class);
    const idState = str(x.id_state);
    return {
      id: String(x.id),
      username: str(x.username) ?? 'Unknown',
      displayName: str(x.display_name),
      email: str(x.email),
      accountStatus: str(x.account_status) ?? 'active',
      isInternal: x.is_internal === true,
      personClass: (klass === 'internal' || klass === 'deleted' ? klass : 'external') as PersonClass,
      createdAt: str(x.created_at),
      lastSessionAt: str(x.last_session_at),
      idState: (['verified', 'pending', 'needs_input', 'rejected'].includes(idState ?? '') ? idState : 'none') as IdState,
      stripeIdentityStatus: str(x.stripe_identity_status),
      balance: num(x.balance),
      balanceFrozen: x.balance_frozen === true,
      posted: num(x.posted),
      offers: num(x.offers),
      hires: num(x.hires),
      completedAsHelper: num(x.completed_as_helper),
    };
  });
  return { items, total: num(raw.total) };
}

export const ID_STATE_LABEL: Record<IdState, string> = {
  verified: 'ID verified',
  pending: 'ID check in progress',
  needs_input: 'ID check needs more',
  rejected: 'ID rejected',
  none: 'No ID check',
};

/* ─────────────────────────────── Live payout check ───────────────────────── */

export interface PayoutReadiness {
  state: 'ready' | 'not_ready' | 'no_account' | 'unavailable';
  error?: string;
  accountId?: string;
  payoutsEnabled?: boolean;
  detailsSubmitted?: boolean;
  currentlyDue: string[];
  pastDue: string[];
  disabledReason: string | null;
  bankAccounts: number | null;
  cachedPayoutsEnabled: boolean | null;
  checkedAt: string | null;
}

export function parsePayoutReadiness(raw: unknown): PayoutReadiness {
  if (!isObj(raw)) return { state: 'unavailable', error: 'no answer', currentlyDue: [], pastDue: [], disabledReason: null, bankAccounts: null, cachedPayoutsEnabled: null, checkedAt: null };
  const state = str(raw.state);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    state: state === 'ready' || state === 'not_ready' || state === 'no_account' ? state : 'unavailable',
    error: str(raw.error) ?? undefined,
    accountId: str(raw.accountId) ?? undefined,
    payoutsEnabled: typeof raw.payoutsEnabled === 'boolean' ? raw.payoutsEnabled : undefined,
    detailsSubmitted: typeof raw.detailsSubmitted === 'boolean' ? raw.detailsSubmitted : undefined,
    currentlyDue: list(raw.currentlyDue),
    pastDue: list(raw.pastDue),
    disabledReason: str(raw.disabledReason),
    bankAccounts: numOrNull(raw.bankAccounts),
    cachedPayoutsEnabled: typeof raw.cachedPayoutsEnabled === 'boolean' ? raw.cachedPayoutsEnabled : null,
    checkedAt: str(raw.checkedAt),
  };
}

function rpcError(error: { code?: string; message?: string }, what: string): Error {
  if (error.code === '42501') return new Error("You don't have permission to see this.");
  if (error.code === 'PGRST202') return new Error(`${what} isn't installed in this environment yet.`);
  return new Error(error.message || `${what} failed`);
}

export const userOverviewClient = {
  async fetchOverview(userId: string): Promise<OverviewResult> {
    const { data, error } = await supabase.rpc('admin_user_overview', { p_user_id: userId });
    if (error) throw rpcError(error, 'admin_user_overview');
    return parseUserOverview(data);
  },

  async fetchPeople(
    filters: PeopleFilters & { page?: number; pageSize?: number }
  ): Promise<{ items: PersonRow[]; total: number; hasMore: boolean }> {
    const args = peopleArgs(filters);
    const { data, error } = await supabase.rpc('admin_people', args);
    if (error) throw rpcError(error, 'admin_people');
    const { items, total } = parsePeople(data);
    return { items, total, hasMore: args.p_offset + items.length < total };
  },

  /** Never throws: a failed Stripe read comes back as state 'unavailable'. */
  async fetchPayoutReadiness(userId: string): Promise<PayoutReadiness> {
    try {
      const { data, error } = await supabase.functions.invoke('admin-profiles', {
        body: { action: 'payoutReadiness', id: userId },
      });
      if (error) return parsePayoutReadiness({ state: 'unavailable', error: error.message });
      if (data?.error) return parsePayoutReadiness({ state: 'unavailable', error: data.error });
      return parsePayoutReadiness(data);
    } catch (e) {
      return parsePayoutReadiness({ state: 'unavailable', error: e instanceof Error ? e.message : 'request failed' });
    }
  },
};
