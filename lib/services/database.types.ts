export type BountyStatus = "open" | "in_progress" | "completed" | "archived" | "deleted" | "cancelled" | "cancellation_requested";

export type Bounty = {
  id: string | number;  // uuid or numeric id
  title: string;
  description: string;
  amount: number;
  is_for_honor: boolean;
  // Public "City, ST" label. On write the client may send the full address;
  // the zz_bounties_privatize_location trigger moves it to
  // bounty_private_locations and stores only the label here. Participants
  // read the address via get_bounty_exact_location().
  location: string;
  // Optional ZIP code, saved as metadata so users with a matching profile
  // ZIP can eventually be matched/notified about this bounty.
  zip_code?: string | null;
  // Write-only: sent when posting/editing, always NULL when read back (the
  // trigger moves them to bounty_private_locations).
  latitude?: number | null;
  longitude?: number | null;
  unit?: string | null;
  // Coarse/display-safe fields: a stable 120-350 m jitter of the exact point,
  // computed once server-side. geom holds this approximate point too.
  approx_latitude?: number | null;
  approx_longitude?: number | null;
  neighborhood?: string | null;
  distance_miles?: number | null;
  timeline: string;
  skills_required: string;
  poster_id: string;
  // Set by the server on every write: tells two copies of the row apart.
  updated_at?: string | null;
  user_id?: string | null;  // Legacy column (NOT NULL in DB, but optional in API contract for backwards compatibility)
  created_at: string;
  status: BountyStatus;
  distance?: number;
  // New optional fields for enhanced posting metadata
  work_type?: 'online' | 'in_person';
  // Optional category selected by the poster at posting time (e.g. 'tech',
  // 'design', 'writing', 'labor', 'delivery', 'other'). See
  // lib/constants/bounty-categories.ts for the canonical list.
  category?: string;
  requirements_payload?: import('../capabilities').BountyRequirementsInput | null;
  requirements_taxonomy_version?: number | null;
  requirements_revision?: number;
  requirements_confirmed_at?: string | null;
  requirements_provenance?: 'poster_declared' | null;
  // Bounty-level trust requirement system — see lib/utils/trust-tier.ts and
  // supabase/migrations/*_bounty_trust_tier.sql. 'standard' means no elevated
  // risk was detected/declared; requires_id_verified is enforced server-side
  // (a BEFORE INSERT trigger on bounty_requests), not just hidden client UI.
  trust_tier?: 'standard' | 'digital_skill' | 'home_entry' | 'animal_care' | 'licensed_trades' | 'vulnerable_people';
  requires_id_verified?: boolean;
  is_time_sensitive?: boolean;
  deadline?: string; // ISO date string when is_time_sensitive === true
  attachments_json?: string; // JSON serialized AttachmentMeta[] (storage format)
  // Rating aggregates for the bounty poster
  averageRating?: number;
  ratingCount?: number;
  // If a bounty has been accepted, store the accepting hunter's id (optional)
  accepted_by?: string;
  // Profile data from joined query (populated when fetched with profile join)
  username?: string;
  poster_avatar?: string | null;
  // Stale bounty fields
  is_stale?: boolean;
  stale_reason?: string;
  stale_detected_at?: string;
  // Stripe payment fields for escrow
  payment_intent_id?: string; // Stripe PaymentIntent ID for escrow
  // Stripe Phase 2 (per-bounty escrow via bounty_payments) routing flag — see
  // lib/utils/payment-architecture.ts. Defaults to 1 (legacy wallet) when
  // unset/null; set to 2 server-side by supabase/functions/bounty-payments
  // just before a Phase 2 PaymentIntent is created for this bounty.
  payment_architecture_version?: number | null;
  // When the poster's wallet is debited into escrow. 'at_post' (the default,
  // and the only value any bounty created before 2026-08-23 has) means
  // fn_reserve_bounty_escrow debited at INSERT time. 'at_accept' means the
  // bounty is live but UNFUNDED, and escrow is reserved inside
  // fn_accept_bounty_request when the poster selects a hunter — see
  // supabase/migrations/20260823120000_deferred_bounty_funding_pay_at_accept.sql.
  //
  // Never trust this field for a funding decision on the client: it is a
  // display hint. The authoritative answer comes from
  // fn_get_bounty_funding_requirement (lib/services/bounty-funding-service.ts),
  // and the invariant itself is enforced by a DB trigger.
  funding_mode?: 'at_post' | 'at_accept' | null;
  // Structured schedule fields (Phase 1: time as first-class citizen)
  schedule_type?: 'asap' | 'scheduled' | 'flexible';
  start_date?: string;         // ISO 8601 timestamptz
  end_date?: string;           // ISO 8601 timestamptz (hard deadline)
  latest_arrival_time?: string; // ISO 8601 timestamptz
  duration_minutes?: number;
  conditional_end_note?: string;
  // Set when the poster approves the hunter's submission (status -> 'completed').
  // See lib/services/completion-service.ts:approveSubmission.
  completed_at?: string | null;
  // True when the poster is an internal/QA profile (profiles.is_internal),
  // defaulted server-side by fn_bounties_default_is_test at insert time.
  // Excluded from the hunter feed, search, and nearby-bounty notifications
  // unless the viewer is internal and has opted in — see
  // hooks/useShowTestBounties.ts and 20260913010000_bounty_test_flag_and_internal_profiles.sql.
  is_test?: boolean;
}

// Lightweight attachment metadata for client state (stored serialized in attachments_json)
export interface AttachmentMeta {
  id: string // uuid or generated id
  name: string
  uri: string // local uri (upload pipeline TBD)
  mimeType?: string
  size?: number // bytes
  remoteUri?: string // where uploaded file is accessible (after upload)
  status?: 'pending' | 'uploading' | 'uploaded' | 'failed'
  progress?: number // 0-1
}

export type Profile = {
  id: string
  username: string
  avatar?: string
  avatar_url?: string // Legacy field, prefer 'avatar'
  banner_url?: string | null
  about?: string | null
  phone?: string | null
  balance: number
  created_at: string
  email?: string | null
  updated_at?: string
  display_name?: string
  location?: string
  title?: string
  skills?: string[] // Array of skill names
  onboarding_completed?: boolean
  // Marketplace persona picked during onboarding ('poster' | 'hunter' | 'both').
  // Distinct from any platform authorization role.
  primary_role?: 'poster' | 'hunter' | 'both' | null
  // Which onboarding flow version this user completed — see
  // lib/context/onboarding-context.tsx CURRENT_ONBOARDING_VERSION.
  onboarding_version?: number | null
  // Progressive profile-completion tracking, e.g. { avatar: true, bio: false }.
  profile_completeness?: Record<string, boolean>
  // Withdrawal and cancellation tracking
  withdrawal_count?: number
  cancellation_count?: number
  // Aggregated rating stats (optional; populated by joined queries).
  // averageRating is null (not 0) when no average is available -- see
  // lib/utils/trust-summary.ts -- so it must never be conflated with a real
  // zero-star average.
  averageRating?: number | null
  ratingCount?: number
  // Bounties completed AS THE HUNTER (optional; populated by joined queries
  // via get_profile_activity_stats_batch -- see bounty-request-service.ts).
  // Distinct from bounties_completed, which is poster-side.
  hunterCompleted?: number
  skill_categories?: string[]
  // Identity verification (Stripe Identity KYC)
  id_verification_status?: 'unverified' | 'pending' | 'verified' | 'rejected'
  selfie_submitted_at?: string
  // Stripe Identity status -- new source of truth for cross-user "ID verified"
  // badges (public_profiles exposes these two; id_verification_status above is
  // legacy/self-only). See lib/utils/normalize-profile.ts's
  // deriveCoarseVerificationStatus.
  stripe_identity_status?: 'unstarted' | 'requires_input' | 'processing' | 'verified' | 'canceled'
  verified_since?: string | null
  // Stripe Connect payout account status. Distinct from `onboarding_completed`
  // (app onboarding) — see supabase/migrations/20260714c_rename_onboarding_complete_to_stripe_connect.sql.
  stripe_connect_onboarding_complete?: boolean
  stripe_connect_charges_enabled?: boolean
  stripe_connect_payouts_enabled?: boolean
  // Last time the user was observed active in-app (throttled). Drives
  // lib/moments/registry.ts's inactive_user_return moment.
  last_session_at?: string | null
  // True for the team's own QA/seed accounts. Single source of truth for
  // "is this a real user" — see lib/services/auth-profile-service.ts's
  // AuthProfile.is_internal and hooks/useShowTestBounties.ts.
  is_internal?: boolean
}

export type Skill = {
  id: string;  // uuid in database
  user_id: string;
  icon: string;
  text: string;
  created_at: string;
}

export type BountyRequest = {
  id: string;  // uuid in database
  bounty_id: string;  // uuid reference
  hunter_id: string;
  poster_id?: string | null;  // denormalized poster reference for faster queries
  user_id?: string | null;  // legacy column; prefer hunter_id
  status: "pending" | "accepted" | "rejected";
  // Who/what rejected it. Any system_* value means no poster decision was made.
  rejection_source?: "poster" | "system_expiry" | "system_bounty_closed" | "system_poster_absent" | "system_hunter_cancelled" | null;
  message?: string | null;  // optional pitch/cover message from the hunter
  // Server-stamped at application time (SBA-02). Whole miles from the hunter
  // to the job's approximate point; 0 = under 1 mile; null = online job or a
  // side had no location. Visible to the poster and the applicant only.
  distance_mi?: number | null;
  is_far?: boolean;  // distance_mi > 50; a flag, not a block
  created_at: string;
  updated_at?: string;
}

export type BountyCancellation = {
  id: string
  bounty_id: string  // uuid reference
  requester_id: string
  requester_type: 'poster' | 'hunter'
  reason: string
  status: 'pending' | 'accepted' | 'rejected' | 'disputed'
  responder_id?: string
  response_message?: string
  refund_amount?: number
  refund_percentage?: number
  created_at: string
  updated_at?: string
  resolved_at?: string
}

export type Database = {
  public: {
    Tables: {
      profiles: {
        Row: Profile
        Insert: Omit<Profile, "id" | "created_at" | "updated_at">
        Update: Partial<Omit<Profile, "id" | "created_at">>
      }
      bounties: {
        Row: Bounty
        Insert: Omit<Bounty, "id" | "created_at">
        Update: Partial<Omit<Bounty, "id" | "created_at">>
      }
      skills: {
        Row: Skill
        Insert: Omit<Skill, "id" | "created_at">
        Update: Partial<Omit<Skill, "id" | "created_at">>
      }
      bounty_requests: {
        Row: BountyRequest
        Insert: Omit<BountyRequest, "id" | "created_at">
        Update: Partial<Omit<BountyRequest, "id" | "created_at">>
      }
    }
    Views: {
      [key: string]: {
        Row: Record<string, unknown>
        Insert: Record<string, unknown>
        Update: Record<string, unknown>
      }
    }
    Functions: {
      [key: string]: {
        Args: Record<string, unknown>
        Returns: unknown
      }
    }
  }
}
