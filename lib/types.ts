/**
 * @fileoverview Authoritative type definitions for BountyExpo
 *
 * This file serves as the single source of truth for all domain types
 * used throughout the application. Do not redefine these types elsewhere.
 *
 * @module lib/types
 */

/**
 * Money type representing currency amounts in cents (USD)
 *
 * @example
 * const bountyAmount: Money = 5000; // $50.00
 * const depositAmount: Money = 10000; // $100.00
 */
export type Money = number;
export type {
  BountyRequirementsInput,
  CapabilityCatalog,
  CapabilityExperience,
  CapabilityProficiency,
  HunterCapability,
  HunterCapabilityInput,
} from './capabilities';

/**
 * Schedule type for a bounty — how the poster wants to express timing.
 *
 * - `asap`: Hunter is needed immediately / as soon as possible.
 * - `scheduled`: A specific date/time window is specified.
 * - `flexible`: No fixed window; poster is flexible on timing.
 */
export type BountyScheduleType = 'asap' | 'scheduled' | 'flexible';

/**
 * Structured scheduling information for a bounty.
 *
 * Time is a first-class concept: every bounty should carry enough temporal
 * context for a hunter to immediately determine whether they are available,
 * and for the platform to rank / notify / filter intelligently.
 *
 * @interface BountySchedule
 * @property {BountyScheduleType} type - High-level schedule category.
 * @property {string} [startDate] - ISO 8601 earliest/preferred start time.
 * @property {string} [endDate] - ISO 8601 hard deadline or latest finish time.
 * @property {string} [latestArrivalTime] - ISO 8601 latest acceptable time for
 *   the hunter to arrive / begin; distinct from endDate when a conditional end
 *   condition exists.
 * @property {number} [durationMinutes] - Estimated task duration in minutes.
 * @property {string} [conditionalEndNote] - Human-readable conditional end
 *   condition (e.g. "until the first Associate arrives"). Should always be
 *   paired with endDate as the hard safety-net deadline.
 */
export interface BountySchedule {
  type: BountyScheduleType;
  startDate?: string;
  endDate?: string;
  latestArrivalTime?: string;
  durationMinutes?: number;
  conditionalEndNote?: string;
}

/**
 * Form values for creating or editing a bounty
 *
 * @interface BountyFormValues
 * @property {string} title - Bounty title (10-200 characters)
 * @property {string} description - Detailed description (50-5000 characters)
 * @property {number} amount - Payment amount in cents
 * @property {boolean} is_for_honor - Whether this is an honor-based bounty (no payment)
 * @property {string} location - Location where work should be performed
 * @property {string} timeline - Legacy free-form timeline text (kept for backwards compat)
 * @property {string} skills_required - Comma-separated list of required skills
 * @property {string} status - Current bounty status
 * @property {BountySchedule} [schedule] - Structured scheduling information
 */
export interface BountyFormValues {
  requirements_payload?: import('./capabilities').BountyRequirementsInput | null;
  title: string;
  description: string;
  amount: number;
  is_for_honor: boolean;
  location: string;
  timeline: string;
  skills_required: string;
  status: string;
  schedule?: BountySchedule;
}

/**
 * User profile information
 *
 * Represents a user's public and private profile data. Some fields are only
 * visible to the profile owner.
 *
 * @interface UserProfile
 * @property {string} id - Unique user identifier (UUID)
 * @property {string} username - Unique username for the user
 * @property {string} [name] - User's display name
 * @property {string} [avatar] - URL to user's avatar image
 * @property {string} [title] - Professional title (e.g., "Full Stack Developer")
 * @property {string[]} [languages] - Languages spoken (e.g., ["English", "Spanish"])
 * @property {string[]} [skills] - Skills and expertise (e.g., ["React", "Node.js"])
 * @property {string} joinDate - ISO 8601 timestamp when user joined
 * @property {string} [bio] - User's biography or description
 * @property {string} [location] - Geographic location (e.g., "San Francisco, CA")
 * @property {string} [portfolio] - Website or portfolio URL
 * @property {'unverified' | 'pending' | 'verified'} [verificationStatus] - Account verification status
 * @property {number} [followerCount] - Number of users following this user
 * @property {number} [followingCount] - Number of users this user follows
 *
 * @example
 * const profile: UserProfile = {
 *   id: "550e8400-e29b-41d4-a716-446655440000",
 *   username: "johndoe",
 *   name: "John Doe",
 *   title: "Full Stack Developer",
 *   skills: ["React", "Node.js", "TypeScript"],
 *   joinDate: "2024-01-01T00:00:00Z",
 *   bio: "Passionate about building great products",
 *   verificationStatus: "verified",
 *   followerCount: 150,
 *   followingCount: 75
 * };
 */
export interface UserProfile {
  id: string;
  username: string;
  name?: string;
  avatar?: string;
  banner_url?: string;
  title?: string;
  languages?: string[];
  skills?: string[];
  joinDate: string;
  bio?: string;
  location?: string;
  portfolio?: string;
  verificationStatus?: 'unverified' | 'pending' | 'verified' | 'rejected' | 'trusted';
  followerCount?: number;
  followingCount?: number;
  // Phase 1 verification fields
  phone_verified?: boolean;
  id_verification_status?: 'unverified' | 'pending' | 'verified' | 'rejected';
  selfie_submitted_at?: string;
  age_verified?: boolean;
  email_confirmed?: boolean;
  // Stripe Identity fields
  stripe_identity_status?: 'unstarted' | 'requires_input' | 'processing' | 'verified' | 'canceled';
  id_verification_rejection_reason?: string;
  verified_since?: string;
  display_name?: string;
}

/**
 * Follow relationship between two users
 *
 * @interface Follow
 * @property {string} id - Unique identifier for the follow relationship
 * @property {string} followerId - ID of the user doing the following
 * @property {string} followingId - ID of the user being followed
 * @property {string} createdAt - ISO 8601 timestamp when follow relationship was created
 */
export interface Follow {
  id: string;
  followerId: string;
  followingId: string;
  createdAt: string;
}

/**
 * Alias for Follow interface (used in some graph contexts)
 * @typedef {Follow} FollowEdge
 */
export type FollowEdge = Follow;

/**
 * Portfolio item showcasing user's work
 *
 * @interface PortfolioItem
 * @property {string} id - Unique identifier
 * @property {string} userId - ID of the user who owns this portfolio item
 * @property {'image' | 'video' | 'file'} type - Type of media
 * @property {string} url - Remote URL for the item
 * @property {string} [thumbnail] - Preview URL for images/videos
 * @property {string} [title] - Title of the portfolio item
 * @property {string} [description] - Description of the work
 * @property {string} [name] - Original file name
 * @property {string} [mimeType] - Content type (e.g., "image/png", "video/mp4")
 * @property {number} [sizeBytes] - File size in bytes
 * @property {string} [category] - Optional free-form tag (e.g. a bounty category id)
 * @property {number} [position] - Display order among this user's items (lower first)
 * @property {string} createdAt - ISO 8601 timestamp when created
 */
export interface PortfolioItem {
  id: string;
  userId: string;
  type: 'image' | 'video' | 'file';
  url: string;
  thumbnail?: string;
  title?: string;
  description?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  category?: string;
  position?: number;
  createdAt: string;
}

/**
 * Chat message within a conversation
 *
 * @interface Message
 * @property {string} id - Unique message identifier
 * @property {string} conversationId - ID of the conversation this message belongs to
 * @property {string} senderId - ID of the user who sent the message
 * @property {string} text - Message content (max 5000 characters)
 * @property {string} createdAt - ISO 8601 timestamp when message was sent
 * @property {string} [replyTo] - ID of message being replied to (for threaded conversations)
 * @property {string} [mediaUrl] - URL to attached media (image, video, file)
 * @property {'sending' | 'sent' | 'delivered' | 'read' | 'failed'} [status] - Message delivery status
 * @property {boolean} [isPinned] - Whether message is pinned in conversation
 *
 * @example
 * const message: Message = {
 *   id: "msg_123",
 *   conversationId: "conv_456",
 *   senderId: "user_789",
 *   text: "I'm interested in your bounty!",
 *   createdAt: "2024-01-01T12:00:00Z",
 *   status: "read"
 * };
 */
export interface Message {
  id: string;
  conversationId?: string;
  senderId: string;
  text: string;
  createdAt: string;
  replyTo?: string | null;
  mediaUrl?: string;
  status?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  isPinned?: boolean;
  /** True when the text field contains a JSON-encoded EncryptedMessage payload */
  isEncrypted?: boolean;
  /**
   * messages.message_type: 'text' for what a person sends, 'system' for the
   * event cards the server writes in someone's name ("Applied to this
   * bounty.", "Submitted the work for review."). Absent on local rows.
   */
  messageType?: string | null;
}

/**
 * Conversation (chat) between users
 *
 * Conversations are typically associated with a bounty but can also be
 * standalone direct messages.
 *
 * @interface Conversation
 * @property {string} id - Unique conversation identifier
 * @property {string} [bountyId] - ID of associated bounty (if conversation is bounty-related)
 * @property {boolean} isGroup - Whether this is a group conversation
 * @property {string} name - Conversation name (e.g., "Bounty: Website Design")
 * @property {string} [avatar] - URL to conversation avatar/thumbnail
 * @property {string} [lastMessage] - Text of the most recent message
 * @property {string} [updatedAt] - ISO 8601 timestamp of last activity
 * @property {string[]} [participantIds] - Array of user IDs participating in conversation
 * @property {number} [unread] - Number of unread messages
 *
 * @example
 * const conversation: Conversation = {
 *   id: "conv_123",
 *   bountyId: "bounty_456",
 *   isGroup: false,
 *   name: "Website Design Discussion",
 *   participantIds: ["user_1", "user_2"],
 *   lastMessage: "Sounds good, let's start!",
 *   updatedAt: "2024-01-01T12:30:00Z",
 *   unread: 2
 * };
 */
export interface Conversation {
  id: string;
  bountyId?: string;
  isGroup: boolean;
  name: string;
  avatar?: string;
  lastMessage?: string;
  updatedAt?: string;
  participantIds: string[]; // ✅ make required (important)
  unread?: number;
  /**
   * When the viewer / the other person last sent a message themselves
   * (PERSON_MESSAGE_RULE, lib/utils/hired-phase.ts), from
   * get_conversation_summaries. `undefined` when the list came from the
   * fallback path (the function is missing): then nobody knows, and My Jobs
   * features no job as quiet. `null`: they never have.
   */
  myLastMessageAt?: string | null;
  otherLastMessageAt?: string | null;
  /** Title of the job it is about; null when it is about none, or it couldn't be read. */
  jobTitle?: string | null;
}

export interface FullConversation extends Conversation {
  messages: Message[];
  /**
   * The conversation the combined view reads live while no job is chosen.
   * NOT where messages go: the combined Chat view picks a job's thread
   * (lib/messaging/job-chat-target.ts).
   */
  realConversationId: string;
  backingConversationIds?: string[];
  /** Each backing conversation with the job it is about (null: no job). */
  threads?: { id: string; bountyId: string | null; createdAt: string | null }[];
}

/**
 * User rating/review for completed bounty work
 *
 * @interface UserRating
 * @property {string} id - Unique rating identifier
 * @property {string} user_id - ID of user being rated (the ratee)
 * @property {string} rater_id - ID of user giving the rating (the rater)
 * @property {string} [bountyId] - ID of bounty this rating is for
 * @property {1 | 2 | 3 | 4 | 5} score - Rating score (1-5 stars)
 * @property {string} [comment] - Optional written review
 * @property {string} createdAt - ISO 8601 timestamp when rating was created
 *
 * @example
 * const rating: UserRating = {
 *   id: "rating_123",
 *   user_id: "hunter_456",
 *   rater_id: "poster_789",
 *   bountyId: "bounty_abc",
 *   score: 5,
 *   comment: "Excellent work, delivered ahead of schedule!",
 *   createdAt: "2024-01-01T15:00:00Z"
 * };
 */
export interface UserRating {
  id: string;
  user_id: string;
  rater_id: string;
  bountyId?: string;
  score: 1 | 2 | 3 | 4 | 5;
  comment?: string;
  createdAt: string;
  // The transaction a review came from (get_user_reviews). Absent on rows read
  // from the raw table.
  raterRole?: 'poster' | 'hunter';
  raterName?: string | null;
  raterAvatar?: string | null;
  /** Null when the poster later deleted the bounty. */
  bountyTitle?: string | null;
  bountyCompletedAt?: string | null;
  isForHonor?: boolean;
}

/** The caller's side of one bounty's rating (get_my_rating_status). */
export interface MyRatingStatus {
  raterRole: 'poster' | 'hunter';
  rateeId: string;
  rateeName: string | null;
  /** The bounty is a completed transaction between the two parties. */
  eligible: boolean;
  alreadyRated: boolean;
}

/**
 * Wallet transaction record
 *
 * Represents any financial transaction in the user's wallet, including
 * deposits, withdrawals, escrow operations, and refunds.
 *
 * @interface WalletTransaction
 * @property {string} id - Unique transaction identifier
 * @property {"escrow" | "release" | "refund" | "deposit" | "withdrawal"} type - Transaction type
 * @property {Money} amount - Transaction amount in cents (positive for credits, negative for debits)
 * @property {string} [bountyId] - Associated bounty ID (for bounty-related transactions)
 * @property {string} createdAt - ISO 8601 timestamp when transaction was created
 * @property {"pending" | "completed" | "failed"} [status] - Transaction status
 * @property {"none" | "pending" | "resolved"} [disputeStatus] - Dispute status if applicable
 * @property {Object} [details] - Additional transaction details
 * @property {string} [details.title] - Transaction description
 * @property {string} [details.method] - Payment method used
 * @property {string} [details.counterparty] - Other party in transaction
 *
 * @example
 * // Deposit transaction
 * const deposit: WalletTransaction = {
 *   id: "txn_123",
 *   type: "deposit",
 *   amount: 10000,
 *   createdAt: "2024-01-01T10:00:00Z",
 *   status: "completed",
 *   disputeStatus: "none",
 *   details: {
 *     title: "Added funds via credit card",
 *     method: "Visa ending in 4242"
 *   }
 * };
 *
 * // Escrow transaction
 * const escrow: WalletTransaction = {
 *   id: "txn_456",
 *   type: "escrow",
 *   amount: -5000,
 *   bountyId: "bounty_789",
 *   createdAt: "2024-01-01T11:00:00Z",
 *   status: "completed",
 *   disputeStatus: "none",
 *   details: {
 *     title: "Escrowed for bounty",
 *     counterparty: "johndoe"
 *   }
 * };
 */
export interface WalletTransaction {
  id: string;
  type: 'escrow' | 'release' | 'refund' | 'deposit' | 'withdrawal';
  amount: Money;
  bountyId?: string;
  createdAt: string;
  status?: 'pending' | 'completed' | 'failed';
  disputeStatus?: 'none' | 'pending' | 'resolved';
  details?: {
    title?: string;
    method?: string;
    counterparty?: string;
  };
}

// Location & Address Types
export interface SavedAddress {
  id: string;
  label: string; // e.g., "Home", "Office", "Studio"
  address: string; // Full address string
  unit?: string;
  latitude?: number;
  longitude?: number;
  createdAt: string;
}

export interface LocationCoordinates {
  latitude: number;
  longitude: number;
}

export interface LocationPermissionState {
  granted: boolean;
  canAskAgain: boolean;
  status: 'granted' | 'denied' | 'undetermined';
}

export interface DistanceFilter {
  enabled: boolean;
  maxDistance: number; // in miles
  unit: 'miles' | 'km';
}

// Report Types
export interface Report {
  id: string;
  user_id: string; // reporter
  content_type: 'bounty' | 'profile' | 'message';
  content_id: string;
  reason: 'spam' | 'harassment' | 'inappropriate' | 'fraud';
  details?: string;
  status: 'pending' | 'reviewed' | 'resolved' | 'dismissed';
  createdAt: string;
  updatedAt?: string;
}

export interface BlockedUser {
  id: string;
  blocker_id: string; // user who blocked
  blocked_id: string; // user who is blocked
  createdAt: string;
}

// Bounty Request
export interface Request {
  id: string;
  bountyId: string;
  hunterId: string;
  posterId?: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

// Bounty Cancellation
export interface BountyCancellation {
  id: string;
  bountyId: string;
  requesterId: string;
  requesterType: 'poster' | 'hunter';
  reason: string;
  status: 'pending' | 'accepted' | 'rejected' | 'disputed';
  responderId?: string;
  responseMessage?: string;
  refundAmount?: number;
  refundPercentage?: number;
  createdAt: string;
  updatedAt?: string;
  resolvedAt?: string;
}

// Bounty Dispute
export interface BountyDispute {
  id: string;
  cancellationId?: string; // Optional — null for workflow-stage disputes
  bountyId: string;
  initiatorId: string;
  respondentId?: string; // The other party in the dispute
  reason: string;
  /** From the legacy evidence_json column, which nothing writes any more. Use disputeService.loadDisputeEvidence. */
  evidence?: DisputeEvidence[];
  /** Rows in dispute_evidence; undefined when they couldn't be counted. */
  evidenceCount?: number;
  status:
    | 'open'
    | 'under_review'
    | 'resolved'
    | 'resolved_hunter_wins'
    | 'resolved_poster_wins'
    | 'closed';
  disputeStage?: 'in_progress' | 'review_verify' | 'cancellation';
  resolution?: string;
  winner?: 'hunter' | 'poster' | null;
  resolvedBy?: string;
  resolvedAt?: string;
  createdAt: string;
  updatedAt?: string;
  // Automation fields
  autoCloseAt?: string;
  escalated?: boolean;
  escalatedAt?: string;
  lastActivityAt?: string;
}

// Dispute Evidence
// Dispute Evidence (persisted)
// This type represents evidence records that exist in the database
// and therefore *must* include the `disputeId` and `uploadedBy` fields.
export interface DisputeEvidence {
  id: string;
  disputeId: string; // Required for database operations
  uploadedBy: string; // Required for database operations
  type: 'text' | 'image' | 'document' | 'link';
  content: string;
  description?: string;
  mimeType?: string;
  fileSize?: number;
  uploadedAt: string;
}

// Local (unsynced) dispute evidence
// Use this type in client-side flows where evidence can be created
// locally before being uploaded/synced to the backend. These fields
// are optional to allow a draft/temporary state prior to persistence.
export interface LocalDisputeEvidence {
  id: string;
  disputeId?: string; // Optional while unsynced
  uploadedBy?: string; // Optional while unsynced
  type: 'text' | 'image' | 'document' | 'link';
  content: string;
  description?: string;
  mimeType?: string;
  fileSize?: number;
  uploadedAt: string;
}

// Dispute Resolution Record
export interface DisputeResolution {
  id: string;
  disputeId: string;
  adminId: string;
  outcome: 'release' | 'refund' | 'split' | 'other';
  amountToHunter: number; // Amount in cents
  amountToPoster: number; // Amount in cents
  rationale: string;
  metadata?: Record<string, any>;
  createdAt: string;
}

// Dispute Comment for mediation
export interface DisputeComment {
  id: string;
  disputeId: string;
  userId: string;
  comment: string;
  isInternal: boolean; // Internal admin notes vs public comments
  createdAt: string;
  updatedAt?: string;
}

// Dispute Appeal
export interface DisputeAppeal {
  id: string;
  disputeId: string;
  appellantId: string;
  reason: string;
  status: 'pending' | 'reviewing' | 'accepted' | 'rejected';
  reviewedBy?: string;
  reviewNotes?: string;
  reviewedAt?: string;
  createdAt: string;
}

// Dispute Audit Log Entry
export interface DisputeAuditLog {
  id: string;
  disputeId: string;
  action: string;
  actorId?: string;
  actorType: 'user' | 'admin' | 'system';
  details?: Record<string, any>;
  createdAt: string;
}

// Attachment metadata for bounties
export interface Attachment {
  id: string;
  name: string;
  uri: string;
  mime?: string;
  mimeType?: string;
  size?: number;
  remoteUri?: string;
  status?: 'pending' | 'uploading' | 'uploaded' | 'failed';
  progress?: number;
}

/**
 * Notification type enumeration
 *
 * Defines all possible notification types in the system.
 *
 * @typedef {'application' | 'acceptance' | 'completion' | 'payment' | 'message' | 'follow' | 'cancellation_request' | 'cancellation_accepted' | 'cancellation_rejected' | 'dispute_created' | 'dispute_resolved' | 'stale_bounty' | 'stale_bounty_cancelled' | 'stale_bounty_reposted'} NotificationType
 *
 * - **application**: Someone applied to your bounty
 * - **acceptance**: Your bounty application was accepted
 * - **completion**: A bounty you're involved in was completed
 * - **payment**: Payment received or processed
 * - **message**: New chat message received
 * - **follow**: Someone followed you
 * - **cancellation_request**: Cancellation requested for bounty
 * - **cancellation_accepted**: Cancellation request was accepted
 * - **cancellation_rejected**: Cancellation request was rejected
 * - **dispute_created**: Dispute was created
 * - **dispute_resolved**: Dispute was resolved
 * - **stale_bounty**: Your bounty has been inactive
 * - **stale_bounty_cancelled**: Stale bounty was cancelled
 * - **stale_bounty_reposted**: Stale bounty was reposted
 */
export type NotificationType =
  | 'application'
  | 'acceptance'
  | 'completion'
  | 'payment'
  | 'message'
  | 'follow'
  | 'cancellation_request'
  | 'cancellation_accepted'
  | 'cancellation_rejected'
  | 'dispute_created'
  | 'dispute_resolved'
  | 'workflow_dispute_created'
  | 'dispute_escalated'
  | 'stale_bounty'
  | 'stale_bounty_cancelled'
  | 'stale_bounty_reposted'
  | 'update'
  | 'review_needed'
  | 'balance_update'
  | 'bounty_nearby'
  | 'bounty_expiry'
  | 'rehire_invite'
  /** Poster and helper: their job chat went quiet for a day with nobody hired (fn_remind_hire_in_app), once per chat. data.role is 'poster' or 'helper', data.hasOffer says whether the helper has an offer waiting, data.conversationId is the chat. */
  | 'hire_in_app_reminder'
  /** Poster-facing: their bounty is missing information hunters look for, or has gotten little response. */
  | 'bounty_quality_nudge'
  /** Poster-facing: their in-person bounty has no location, so no hunter can ever be matched to it. Sent once by fn_escalate_stale_bounty_liquidity. */
  | 'bounty_location_nudge'
  /** Poster-facing: one digest per bounty once its oldest unanswered application is 1h/24h old (data.stage), at most 2 per bounty (SBA-04). data.applicantCount / data.bountyTitle describe the bounty; requestId is the oldest unanswered application, so a single-applicant reminder can be actioned from NotificationActionSheet (count > 1 navigates instead). Rows queued before SBA-04 were per application and lack applicantCount. */
  | 'application_pending_reminder'
  /** Hunter-facing: their application auto-closed after request_expiry_hours of poster silence. Not a rejection -- the poster never decided. */
  | 'application_expired'
  /** Hunter-facing: their pending application auto-closed because the bounty itself left status='open' (deleted, cancelled, filled by another hunter). Not a rejection -- the poster never decided on this request. */
  | 'application_bounty_closed'
  /** Hunter-facing (SBA-09): one per hunter per local day, from 17:00, reporting every application_expired / application_bounty_closed since the last one. Those two types are then in-app only and stored already read (data.heldForDigest). data.items lists each closed application, data.alternatives up to three live bounties, and data.bountyId is the first alternative when there is one. */
  | 'application_closure_digest'
  /** Hunter-facing: the poster chose someone else, so this pending offer closed (fn_notify_offer_not_chosen, from the hire's own transaction). One unread in-app row and one push per helper per job; never emailed. data.bountyId opens the job; data.applicationId is the closed offer (never requestId, which would show the poster's Accept / Decline). */
  | 'offer_not_chosen'
  /** Poster- or helper-facing: a reminder an operator sent from the admin console about one job (admin_send_nudge, 20261211130100), at most one per job per person per 24h. data.bountyId is the job, data.template picks the screen it opens (lib/services/notification-deep-links.ts), data.nudgeId ties it to admin_nudges. */
  | 'admin_nudge'
  /** Poster-facing: they approved a hunter's work 24h ago and still haven't rated them. Fires once per completion_submissions row. */
  | 'rating_reminder'
  /** Poster-facing, local only (lib/services/draft-reminder.ts): their unfinished post has sat untouched for 24h. Scheduled on the device that holds the draft, never sent by the server or stored in notifications; data.stepsLeft is how many composer steps remain. */
  | 'draft_reminder'
  | 'account_warning'
  | 'account_restricted'
  | 'payout_paid'
  | 'payout_failed'
  | 'payout_canceled'
  | 'withdrawal_reversed'
  | 'bank_disconnected'
  | 'payout_method_changed'
  /** Hunter-facing: their work was approved but the payout is waiting on their Stripe payout setup. */
  | 'payout_setup_required'
  /** Poster-facing: they approved the work; the payment releases once the hunter finishes payout setup. */
  | 'release_waiting_on_hunter'
  /** Hunter-facing, push and email only for now (webhooks' v3 onboarding re-check sends it with skipInApp; not in notifications_type_check). They finished payout setup and data.bountyIds lists the payments now waiting to be released to them. */
  | 'payout_setup_complete'
  | 'verification_submitted'
  | 'verification_verified'
  | 'verification_rejected'
  | 'verification_canceled'
  | 'marketing_promo'
  /** "Can we share how your job went?": completed-bounty proof consent, answered on the web (/manage/?view=share). */
  | 'proof_consent_request'
  /** Operator-facing payment-integrity page. Admin recipients only. */
  | 'reconciliation_alert'
  /** Scam/abuse flag from moderation-sweep. Admin recipients only. */
  | 'moderation_alert'
  /** Daily roll-up of warning/info findings. Non-urgent; maps to 'payments' category. */
  | 'reconciliation_digest'
  /** The Bounty team replied in the support chat (support-reply-webhook). data.ticketId opens /support/<ticketId>. The webhook emails the reply itself, so process-notification never does. */
  | 'support_reply';

/**
 * Notification category — the redesigned notification system's top-level
 * grouping, used for per-category channel preferences, Notification Center
 * filters, and quiet-hours/urgency rules. See lib/config/notification-taxonomy.ts
 * for the NotificationType -> NotificationCategory mapping (mirrored by hand in
 * supabase/functions/process-notification/index.ts, which can't import from lib/).
 */
export type NotificationCategory =
  | 'marketplace'
  | 'messages'
  | 'payments'
  | 'security'
  | 'verification'
  | 'followers'
  | 'marketing';

/**
 * User notification
 *
 * @interface Notification
 * @property {string} id - Unique notification identifier
 * @property {string} user_id - ID of user receiving the notification
 * @property {NotificationType} type - Type of notification
 * @property {string} title - Notification title
 * @property {string} body - Notification body text
 * @property {Object} [data] - Additional data payload specific to notification type
 * @property {string} [data.bountyId] - Related bounty ID
 * @property {string} [data.messageId] - Related message ID
 * @property {string} [data.userId] - Related user ID
 * @property {string} [data.hunterId] - Related hunter ID
 * @property {string} [data.senderId] - Related sender ID
 * @property {string} [data.followerId] - Related follower ID
 * @property {number} [data.amount] - Related amount (for payment notifications)
 * @property {string} [data.cancellationId] - Related cancellation ID
 * @property {boolean} read - Whether notification has been read
 * @property {string} created_at - ISO 8601 timestamp when created
 *
 * @example
 * const notification: Notification = {
 *   id: "notif_123",
 *   user_id: "user_456",
 *   type: "application",
 *   title: "New application on your bounty",
 *   body: "John Doe applied to your bounty 'Website Design'",
 *   data: {
 *     bountyId: "bounty_789",
 *     userId: "user_abc"
 *   },
 *   read: false,
 *   created_at: "2024-01-01T12:00:00Z"
 * };
 */
export interface Notification {
  id: string;
  user_id: string;
  type: NotificationType;
  category?: NotificationCategory;
  title: string;
  body: string;
  data?: {
    bountyId?: string;
    messageId?: string;
    userId?: string;
    hunterId?: string;
    senderId?: string;
    followerId?: string;
    amount?: number;
    cancellationId?: string;
    requestId?: string;
    /** application_pending_reminder digests: unanswered applications on the bounty, and its title. */
    applicantCount?: number;
    bountyTitle?: string;
    conversationId?: string;
    stripeDisputeId?: string;
    deepLinkPath?: string;
    [key: string]: any;
  };
  read: boolean;
  /** Bundle count — >1 means this row represents multiple merged events (e.g. "3 people applied"). */
  count?: number;
  archived?: boolean;
  created_at: string;
}

// Search & Filter Types
export type BountySortOption =
  | 'date_desc'
  | 'date_asc'
  | 'amount_desc'
  | 'amount_asc'
  | 'distance_asc';
export type UserSortOption = 'relevance' | 'followers_desc' | 'date_desc';

export interface BountySearchFilters {
  keywords?: string;
  location?: string;
  minAmount?: number;
  maxAmount?: number;
  status?: string[];
  workType?: 'online' | 'in_person';
  isForHonor?: boolean;
  skills?: string[];
  sortBy?: BountySortOption;
  limit?: number;
  offset?: number;
}

export interface UserSearchFilters {
  keywords?: string;
  skills?: string[];
  location?: string;
  verificationStatus?: 'unverified' | 'pending' | 'verified';
  sortBy?: UserSortOption;
  limit?: number;
  offset?: number;
}

export interface SearchResult<T> {
  results: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface RecentSearch {
  id: string;
  type: 'bounty' | 'user';
  query: string;
  filters?: BountySearchFilters | UserSearchFilters;
  timestamp: string;
}

// Saved Search for alerts
export interface SavedSearch {
  id: string;
  userId: string;
  name: string;
  type: 'bounty' | 'user';
  query: string;
  filters?: BountySearchFilters | UserSearchFilters;
  alertsEnabled: boolean;
  createdAt: string;
  lastNotifiedAt?: string;
}

// Autocomplete suggestion
export interface AutocompleteSuggestion {
  id: string;
  type: 'bounty' | 'user' | 'skill';
  text: string;
  subtitle?: string;
  icon?: string;
}

// Trending bounty data
export interface TrendingBounty {
  id: string;
  title: string;
  description?: string;
  amount?: number;
  isForHonor?: boolean;
  viewCount: number;
  applicationCount: number;
  trendingScore: number;
  createdAt: string;
  posterUsername?: string;
  posterAvatar?: string;
}
