/**
 * The admin bounty case file: one read that answers "why isn't this moving,
 * and what do I do?" (Admin Operations Audit OPS-09, OPS-13, OPS-04, COM-02).
 *
 *   admin_bounty_case(id)            stage, waiting on, since, money with fee,
 *                                    offers, work, cancellations, disputes,
 *                                    review items, data-integrity notes; a
 *                                    hard-deleted job rebuilt from its events
 *   admin_bounty_communications(id)  message counts and times per side,
 *                                    notification and outbox delivery outcomes.
 *                                    Never message text.
 *
 * The stage is computed on the server from the same inputs, in the same order,
 * as the app's jobStage() (lib/utils/job-stage.ts), so the admin and the poster
 * name the same moment. Labels here are the admin's words for those keys.
 *
 * A section the server could not read comes back as { unavailable: true }; it
 * is mapped to `'unavailable'` so a screen says "couldn't check", never 0.
 */
import { supabase } from '../supabase';
import type { StageKey } from '../utils/stage-copy-types';
import { deriveVerificationStatus } from '../utils/verification-badges';
import { normalizeProofItems, type AdminProofItem } from './proof-items';

export type WaitingOn = 'poster' | 'helper' | 'admin' | 'system' | 'nobody';
export type BountyClass = 'external' | 'internal' | 'unknown';
export type PaymentType = 'honor' | 'pays_at_hire' | 'funded' | 'unknown';
export type Section<T> = T | 'unavailable';

export type OfferOutcome =
  | 'hired'
  | 'accepted_not_hired'
  | 'declined_by_poster'
  | 'expired'
  | 'closed_poster_absent'
  | 'closed_job_closed'
  | 'closed_job_deleted'
  | 'closed_helper_cancelled'
  | 'closed_unknown_reason'
  | 'past_expiry_still_open'
  | 'waiting';

export type IdCheckState = ReturnType<typeof deriveVerificationStatus>;

export interface CaseStage {
  key: StageKey;
  waitingOn: WaitingOn;
  since: string | null;
  hours: number | null;
  inputs: Record<string, unknown>;
}

export interface CaseMoney {
  financialStatus: string;
  holdReason: string | null;
  escrow: number;
  released: number;
  refunded: number;
  fee: number;
  held: number;
  stripeConfirmed: boolean;
  webhookEvents: number;
  pendingLedgerCount: number;
  adjustmentCount: number;
  adjustmentAmount: number;
  transactionCount: number;
  v2Payments: {
    status: string;
    amount: number;
    fee: number | null;
    charged: boolean;
    transferred: boolean;
    refunded: boolean;
    createdAt: string;
  }[];
}

export interface CasePerson {
  id: string;
  username: string | null;
  accountStatus: string;
  riskLevel?: string | null;
  isInternal?: boolean;
  idCheck?: IdCheckState;
}

export interface CaseOffer {
  id: string;
  helperId: string | null;
  helperName: string | null;
  helperAccountStatus: string | null;
  idCheck: IdCheckState | null;
  distanceMi: number | null;
  isFar: boolean | null;
  offeredAt: string;
  message: string | null;
  posterInteractedAt: string | null;
  status: string;
  rejectionSource: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
  expiresAt: string | null;
  outcome: OfferOutcome;
}

export interface CaseSubmission {
  id: string;
  helperId: string | null;
  helperName: string | null;
  status: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  revisionCount: number;
  message: string | null;
  proofItems: AdminProofItem[];
  posterFeedback: string | null;
  reviewEscalatedAt: string | null;
}

export interface CaseCancellation {
  id: string;
  status: string;
  requesterType: string | null;
  requesterId: string | null;
  requesterName: string | null;
  reason: string | null;
  requestedAt: string | null;
  refundPercentage: number | null;
  refundAmount: number | null;
  responseMessage: string | null;
  resolvedAt: string | null;
}

export interface CaseDispute {
  id: string;
  status: string;
  reason: string | null;
  openedBy: 'poster' | 'helper' | 'card_issuer' | 'other';
  escalated: boolean;
  createdAt: string | null;
  resolvedAt: string | null;
}

export interface CaseReviewItem {
  id: string;
  kind: string;
  reasonCode: string | null;
  status: string;
  openedAt: string | null;
  dueAt: string | null;
  resolvedAt: string | null;
  disputeId: string | null;
}

export interface CaseIntegrityNote {
  code: string;
  note: string;
}

export interface AdminBountyCase {
  kind: 'live';
  bounty: {
    id: string;
    title: string;
    status: string;
    amount: number | null;
    isForHonor: boolean;
    fundingMode: string | null;
    posterId: string | null;
    acceptedBy: string | null;
    isTest: boolean;
  };
  bountyClass: BountyClass;
  paymentType: PaymentType;
  stage: CaseStage;
  people: Section<{ poster: CasePerson | null; helper: CasePerson | null; formerPosterId: string | null }>;
  money: Section<CaseMoney | null>;
  offers: Section<CaseOffer[]>;
  offerPolicy: { expiryHours: number; interactedExpiryHours: number; lifecycleEnabledAt: string | null };
  work: Section<CaseSubmission[]>;
  cancellations: Section<CaseCancellation[]>;
  disputes: Section<CaseDispute[]>;
  openDisputeId: string | null;
  reviewItems: Section<CaseReviewItem[]>;
  integrity: CaseIntegrityNote[];
}

/** A job whose row is gone, rebuilt read-only from bounty_events. */
export interface AdminDeletedBountyCase {
  kind: 'deleted';
  bounty: {
    id: string;
    title: string | null;
    category: string | null;
    amount: number | null;
    isForHonor: boolean;
    fundingMode: string | null;
    createdAt: string | null;
    posterId: string | null;
    acceptedBy: string | null;
    isTest: boolean;
    lastStatus: string | null;
  };
  deletion: { at: string; actorId: string | null; actorKind: string | null; byPoster: boolean | null } | null;
  posterName: string | null;
  eventCount: number;
  offerCount: number;
}

export interface AdminBountyCommunications {
  chat: Section<{
    conversations: number;
    bySide: Partial<
      Record<
        'poster' | 'helper' | 'other',
        { messages: number; automated: number; firstMessageAt: string | null; lastMessageAt: string | null; lastAnyAt: string | null }
      >
    >;
  }>;
  notifications: Section<{ id: string; type: string | null; recipientRole: string; createdAt: string; read: boolean }[]>;
  outbox: Section<
    {
      id: string;
      type: string | null;
      recipientRoles: string[];
      recipientCount: number | null;
      status: string;
      attempts: number;
      createdAt: string;
      lastError: string | null;
      push: Record<string, number> | null;
      emailFallback: boolean;
    }[]
  >;
  reminders: Section<{ stage: number; sentAt: string; applicantCount: number | null; source: string | null }[]>;
  pushTokens: Section<{ poster: number | null; helper: number | null }>;
  threadRead: { available: boolean; reason: string };
}

// ── Words ─────────────────────────────────────────────────────────────────

/** Every StageKey, in the admin's words. 'not_chosen' is a helper's own view. */
export const ADMIN_STAGE_LABELS: Record<StageKey, string> = {
  posted: 'Live, no offers yet',
  choosing: 'Choosing a helper',
  payment_confirming: 'Payment confirming',
  not_chosen: 'Not chosen',
  hired: 'Hired, no word yet',
  working: 'Helper working',
  silent: 'Helper gone quiet',
  change_requested: 'Change requested',
  reviewing: 'Poster checking the work',
  paying: 'Paying the helper',
  releasing: 'Payment settling',
  finished: 'Finished',
  paused: 'Paused: problem reported',
  cancel_requested: 'Request to cancel',
  deadline_passed: 'Deadline passed',
  closed: 'Closed',
};

export function stageLabel(key: string | null | undefined): string {
  return (key && ADMIN_STAGE_LABELS[key as StageKey]) || 'Unknown stage';
}

export function waitingOnLabel(w: WaitingOn): string {
  switch (w) {
    case 'poster':
      return 'Waiting on the poster';
    case 'helper':
      return 'Waiting on the helper';
    case 'admin':
      return 'Waiting on us';
    case 'system':
      return 'Waiting on the system';
    default:
      return 'Nothing to wait for';
  }
}

export const PAYMENT_TYPE_LABELS: Record<PaymentType, string> = {
  honor: 'For honor',
  pays_at_hire: 'Pays at hire',
  funded: 'Paid when posted',
  unknown: 'Payment type unknown',
};

export const CLASS_LABELS: Record<BountyClass, string> = {
  external: 'External',
  internal: 'Internal / test',
  unknown: 'Poster account deleted',
};

export const OFFER_OUTCOME_LABELS: Record<OfferOutcome, string> = {
  hired: 'Hired',
  accepted_not_hired: 'Accepted, not the hire',
  declined_by_poster: 'Declined by the poster',
  expired: 'Closed: no answer in time',
  closed_poster_absent: 'Closed: poster away',
  closed_job_closed: 'Closed: job closed',
  closed_job_deleted: 'Closed: poster deleted the job',
  closed_helper_cancelled: 'Closed: helper cancelled',
  closed_unknown_reason: 'Closed (no reason recorded)',
  past_expiry_still_open: 'Past its expiry, still open',
  waiting: 'Waiting for the poster',
};

/** Who made an event, from the actor_kind the status trigger now records (OPS-07). */
export function actorKindLabel(kind: unknown): string | null {
  switch (kind) {
    case 'admin':
      return 'by an admin';
    case 'system':
      return 'by the system';
    case 'poster':
      return 'by the poster';
    case 'helper':
      return 'by the helper';
    case 'user':
      return 'by another user';
    case 'unattributed':
      return 'actor not recorded, shown as the poster';
    default:
      return null;
  }
}

// ── Mapping ───────────────────────────────────────────────────────────────

const num = (v: unknown): number => (typeof v === 'number' ? v : v == null || v === '' ? 0 : Number(v) || 0);
const optNum = (v: unknown): number | null => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown): string | null => (v == null ? null : String(v));

function unavailable(v: unknown): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v) && (v as { unavailable?: unknown }).unavailable === true;
}

function section<T>(raw: unknown, map: (raw: any) => T): Section<T> {
  return unavailable(raw) ? 'unavailable' : map(raw);
}

function idCheck(raw: any): IdCheckState | null {
  if (!raw || typeof raw !== 'object') return null;
  return deriveVerificationStatus({
    stripe_identity_status: raw.stripe_identity_status ?? undefined,
    id_verification_status: raw.id_verification_status ?? undefined,
    phone_verified: raw.phone_verified === true,
    age_verified: raw.age_verified === true,
    username: raw.username ?? undefined,
    display_name: raw.display_name ?? undefined,
    avatar_url: raw.avatar ?? undefined,
    bio: raw.about ?? undefined,
  });
}

// Rejection sources newer than admin_bounty_case(), which reports them as
// 'closed_unknown_reason' (20261211170100, 20261210130000).
function offerOutcome(o: any): OfferOutcome {
  const outcome = (o.outcome ?? 'waiting') as OfferOutcome;
  if (outcome !== 'closed_unknown_reason') return outcome;
  if (o.rejection_source === 'poster_deleted') return 'closed_job_deleted';
  if (o.rejection_source === 'system_hunter_cancelled') return 'closed_helper_cancelled';
  return outcome;
}

function person(raw: any): CasePerson | null {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  return {
    id: String(raw.id),
    username: str(raw.username),
    accountStatus: raw.account_status ?? 'active',
    riskLevel: raw.risk_level ?? null,
    isInternal: raw.is_internal === true,
    idCheck: raw.id_check ? (idCheck(raw.id_check) ?? undefined) : undefined,
  };
}

const list = (raw: unknown): any[] => (Array.isArray(raw) ? raw : []);

export function mapBountyCase(raw: any): AdminBountyCase | AdminDeletedBountyCase | null {
  if (!raw || raw.found === false) return null;
  if (raw.deleted === true) {
    const b = raw.bounty ?? {};
    const d = raw.deletion;
    return {
      kind: 'deleted',
      bounty: {
        id: String(b.id),
        title: str(b.title),
        category: str(b.category),
        amount: optNum(b.amount),
        isForHonor: b.is_for_honor === true,
        fundingMode: str(b.funding_mode),
        createdAt: str(b.created_at),
        posterId: str(b.poster_id),
        acceptedBy: str(b.accepted_by),
        isTest: b.is_test === true,
        lastStatus: str(b.last_status),
      },
      deletion: d
        ? { at: String(d.at), actorId: str(d.actor_id), actorKind: str(d.actor_kind), byPoster: d.by_poster ?? null }
        : null,
      posterName: str(raw.poster?.username),
      eventCount: num(raw.event_count),
      offerCount: num(raw.offer_count),
    };
  }

  const b = raw.bounty ?? {};
  const st = raw.stage ?? {};
  return {
    kind: 'live',
    bounty: {
      id: String(b.id),
      title: b.title ?? '',
      status: b.status ?? 'open',
      amount: optNum(b.amount),
      isForHonor: b.is_for_honor === true,
      fundingMode: str(b.funding_mode),
      posterId: str(b.poster_id),
      acceptedBy: str(b.accepted_by),
      isTest: b.is_test === true,
    },
    bountyClass: (raw.class ?? 'unknown') as BountyClass,
    paymentType: (raw.payment_type ?? 'unknown') as PaymentType,
    stage: {
      key: (st.key ?? 'closed') as StageKey,
      waitingOn: (st.waiting_on ?? 'nobody') as WaitingOn,
      since: str(st.since),
      hours: optNum(st.hours),
      inputs: st.inputs ?? {},
    },
    people: section(raw.people, (p) => ({
      poster: person(p?.poster),
      helper: person(p?.helper),
      formerPosterId: str(p?.former_poster_id),
    })),
    money: section(raw.money, (m) =>
      m
        ? {
            financialStatus: m.financial_status ?? 'not_applicable',
            holdReason: str(m.hold_reason),
            escrow: num(m.escrow),
            released: num(m.released),
            refunded: num(m.refunded),
            fee: num(m.fee),
            held: num(m.held),
            stripeConfirmed: m.stripe_confirmed === true,
            webhookEvents: num(m.webhook_events),
            pendingLedgerCount: num(m.pending_ledger_count),
            adjustmentCount: num(m.adjustment_count),
            adjustmentAmount: num(m.adjustment_amount),
            transactionCount: num(m.transaction_count),
            v2Payments: list(m.v2_payments).map((p) => ({
              status: String(p.status),
              amount: num(p.amount),
              fee: optNum(p.fee),
              charged: p.charged === true,
              transferred: p.transferred === true,
              refunded: p.refunded === true,
              createdAt: String(p.created_at),
            })),
          }
        : null
    ),
    offers: section(raw.offers, (rows) =>
      list(rows).map((o) => ({
        id: String(o.id),
        helperId: str(o.helper_id),
        helperName: str(o.helper_name),
        helperAccountStatus: str(o.helper_account_status),
        idCheck: idCheck(o.id_check),
        distanceMi: optNum(o.distance_mi),
        isFar: o.is_far == null ? null : o.is_far === true,
        offeredAt: String(o.offered_at),
        message: str(o.message),
        posterInteractedAt: str(o.poster_interacted_at),
        status: String(o.status),
        rejectionSource: str(o.rejection_source),
        acceptedAt: str(o.accepted_at),
        rejectedAt: str(o.rejected_at),
        expiresAt: str(o.expires_at),
        outcome: offerOutcome(o),
      }))
    ),
    offerPolicy: {
      expiryHours: num(raw.offer_policy?.expiry_hours) || 72,
      interactedExpiryHours: num(raw.offer_policy?.interacted_expiry_hours) || 168,
      lifecycleEnabledAt: str(raw.offer_policy?.lifecycle_enabled_at),
    },
    work: section(raw.work, (rows) =>
      list(rows).map((s) => ({
        id: String(s.id),
        helperId: str(s.helper_id),
        helperName: str(s.helper_name),
        status: String(s.status ?? 'pending'),
        submittedAt: str(s.submitted_at),
        reviewedAt: str(s.reviewed_at),
        revisionCount: num(s.revision_count),
        message: str(s.message),
        proofItems: normalizeProofItems(s.proof_items),
        posterFeedback: str(s.poster_feedback),
        reviewEscalatedAt: str(s.review_escalated_at),
      }))
    ),
    cancellations: section(raw.cancellations, (rows) =>
      list(rows).map((c) => ({
        id: String(c.id),
        status: String(c.status),
        requesterType: str(c.requester_type),
        requesterId: str(c.requester_id),
        requesterName: str(c.requester_name),
        reason: str(c.reason),
        requestedAt: str(c.requested_at),
        refundPercentage: optNum(c.refund_percentage),
        refundAmount: optNum(c.refund_amount),
        responseMessage: str(c.response_message),
        resolvedAt: str(c.resolved_at),
      }))
    ),
    disputes: section(raw.disputes, (rows) =>
      list(rows).map((d) => ({
        id: String(d.id),
        status: String(d.status),
        reason: str(d.reason),
        openedBy: (d.opened_by ?? 'other') as CaseDispute['openedBy'],
        escalated: d.escalated === true,
        createdAt: str(d.created_at),
        resolvedAt: str(d.resolved_at),
      }))
    ),
    openDisputeId: raw.open_dispute_id != null ? String(raw.open_dispute_id) : null,
    reviewItems: section(raw.review_items, (rows) =>
      list(rows).map((q) => ({
        id: String(q.id),
        kind: String(q.kind),
        reasonCode: str(q.reason_code),
        status: String(q.status),
        openedAt: str(q.opened_at),
        dueAt: str(q.due_at),
        resolvedAt: str(q.resolved_at),
        disputeId: q.dispute_id != null ? String(q.dispute_id) : null,
      }))
    ),
    integrity: list(raw.integrity).map((n) => ({ code: String(n.code), note: String(n.note) })),
  };
}

export function mapBountyCommunications(raw: any): AdminBountyCommunications {
  return {
    chat: section(raw?.chat, (c) => {
      const bySide: Record<string, any> = {};
      for (const [side, v] of Object.entries((c?.by_side ?? {}) as Record<string, any>)) {
        bySide[side] = {
          messages: num(v.messages),
          automated: num(v.automated),
          firstMessageAt: str(v.first_message_at),
          lastMessageAt: str(v.last_message_at),
          lastAnyAt: str(v.last_any_at),
        };
      }
      return { conversations: num(c?.conversations), bySide };
    }),
    notifications: section(raw?.notifications, (rows) =>
      list(rows).map((n) => ({
        id: String(n.id),
        type: str(n.type),
        recipientRole: String(n.recipient_role ?? 'other'),
        createdAt: String(n.created_at),
        read: n.read === true,
      }))
    ),
    outbox: section(raw?.outbox, (rows) =>
      list(rows).map((o) => ({
        id: String(o.id),
        type: str(o.type),
        recipientRoles: list(o.recipient_roles).map(String),
        recipientCount: optNum(o.recipient_count),
        status: String(o.status ?? 'unknown'),
        attempts: num(o.attempts),
        createdAt: String(o.created_at),
        lastError: str(o.last_error),
        push: o.push && typeof o.push === 'object' ? (o.push as Record<string, number>) : null,
        emailFallback: o.email_fallback === true,
      }))
    ),
    reminders: section(raw?.reminders, (rows) =>
      list(rows).map((r) => ({
        stage: num(r.stage),
        sentAt: String(r.sent_at),
        applicantCount: optNum(r.applicant_count),
        source: str(r.source),
      }))
    ),
    pushTokens: section(raw?.push_tokens, (p) => ({ poster: optNum(p?.poster), helper: optNum(p?.helper) })),
    threadRead: {
      available: raw?.thread_read?.available === true,
      reason: String(raw?.thread_read?.reason ?? 'Reading message text needs the break-glass decision.'),
    },
  };
}

function unwrapRpc<T>({ data, error }: { data: T; error: { message?: string } | null }): T {
  if (error) throw new Error(error.message || 'The admin read failed');
  return data;
}

export const bountyCaseClient = {
  /** Null when no bounty and no event history exist for this id. */
  async fetchCase(bountyId: string): Promise<AdminBountyCase | AdminDeletedBountyCase | null> {
    const data = unwrapRpc(await supabase.rpc('admin_bounty_case', { p_bounty_id: bountyId }));
    return mapBountyCase(data);
  },

  async fetchCommunications(bountyId: string): Promise<AdminBountyCommunications> {
    const data = unwrapRpc(await supabase.rpc('admin_bounty_communications', { p_bounty_id: bountyId }));
    return mapBountyCommunications(data);
  },
};
