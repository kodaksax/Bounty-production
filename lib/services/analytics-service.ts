// lib/services/analytics-service.ts - Analytics tracking service backed by PostHog
//
// PostHog is the single source of truth for product analytics. This service
// provides a typed, app-wide facade over the shared PostHog client defined in
// `lib/posthog.ts`, so non-React surfaces (services, hooks, startup) emit the
// exact same events into the exact same PostHog project as the React
// `usePostHog()` hook and autocapture.
import type { analytics as HeyCatchAnalytics } from '@heycatch/sdk';
import { Platform } from 'react-native';
import type { PaymentFlow } from '../utils/stripe-error';
import {
    isPostHogReady,
    capture as posthogCapture,
    flush as posthogFlush,
    identify as posthogIdentify,
    reset as posthogReset,
    screen as posthogScreen,
    setPersonProperties as posthogSetPersonProperties,
} from '../posthog';

// @heycatch/sdk is resolved lazily and defensively instead of being imported
// at module scope.
//
// app/_layout.tsx imports this service, so a static import here is evaluated
// as part of the root layout module. Anything the SDK -- or the separate copy
// of posthog-react-native it bundles -- throws on import would then take the
// app down before React ever mounts, leaving it frozen on the splash screen
// with no crash report and no Sentry event. See the note in app/_layout.tsx.
//
// Deferring it means the first failure surfaces at an ordinary call site
// (all of which already swallow errors) rather than at startup.
type HeyCatchApi = typeof HeyCatchAnalytics;

let heycatchModule: HeyCatchApi | null | undefined;

const heycatch = (): HeyCatchApi | null => {
  if (heycatchModule !== undefined) return heycatchModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    // Cast through unknown: @heycatch/sdk ships separate declaration files per
    // export condition, so the type require() resolves to is structurally
    // identical to the imported one but not identical by nominal identity.
    heycatchModule =
      ((require('@heycatch/sdk').analytics ?? null) as unknown) as HeyCatchApi | null;
  } catch {
    heycatchModule = null;
  }
  return heycatchModule;
};

// Track key user events according to requirements.
//
// ── CANONICAL MARKETPLACE-LIFECYCLE EVENTS ─────────────────────────────────
// The names below are the canonical taxonomy for the real marketplace
// lifecycle. Several were renamed in place from older names on 2026-08-28
// (see docs/analytics/EVENT_TAXONOMY_CUTOVER.md § "Canonical rename"):
//
//   composer_opened        (was post_flow_started)
//   bounty_started         (was post_started)
//   bounty_submitted       (new — publish attempt, before success)
//   bounty_published       (unchanged name; post_published folded into it)
//   bounty_cancelled       (unchanged)
//   bounty_viewed          (unchanged)
//   application_started    (was bounty_claim_started)
//   application_submitted  (was bounty_claim_submitted)
//   application_failed     (was bounty_claim_failed)
//   application_withdrawn  (new — hunter retracts a pending application)
//   application_accepted   (was bounty_claimed / bounty_accepted, de-duped)
//   work_started           (new — bounty transitions to in_progress)
//   completion_submitted   (new — hunter submits work for review)
//   bounty_completed       (unchanged)
//   dispute_started        (was dispute_opened; now also covers workflow disputes)
//   signup_completed       (was user_signed_up)
//   onboarding_completed   (unchanged; NOT an activation gate, see below)
//   role_selected          (was onboarding_role_selected)
//   poster_activated       (new — first successful publish, see lib/analytics/lifecycle.ts)
//   hunter_activated       (new — first accepted application)
//
// Activation (2026-10-26, docs/analytics/POSTER_ACTIVATION_FUNNEL.md): the
// poster funnel is signup_completed -> role_selected {role: poster} ->
// bounty_started -> bounty_published, and `poster_activated` is the single
// activation KPI. `onboarding_completed` means the onboarding screens ended,
// which is neither necessary nor sufficient for posting. Don't gate funnels,
// cohorts or "activated" counts on it.
//
// Every canonical event SHOULD carry, where known: bounty_id, amount,
// application_id, role ('poster' | 'hunter'), surface, and source/referrer.
// Never attach raw message/description text, emails, or precise coordinates.
// (One exception: waitlist_captured sets `waitlist_email` as a PostHog-only
// person property — see the event's comment below.)
// PostHog is behavioural analytics; the Supabase row state is operational truth.
// ──────────────────────────────────────────────────────────────────────────
export type AnalyticsEvent =
  | 'capabilities_saved'
  | 'qualification_match_evaluated'
  // App lifecycle / acquisition funnel. `app_opened` is the canonical open
  // event (once per cold start). The SDK's duplicate `Application Opened` is
  // dropped in lib/posthog.ts before_send.
  | 'app_opened'
  // Mandatory-update gate (lib/app-version/gate-controller.ts). New concept,
  // retires nothing: no version-check events existed before 2026-11-30.
  | 'app_version_check_started'
  | 'app_version_check_completed'
  | 'app_version_check_failed'
  | 'app_update_required'
  | 'app_update_button_clicked'
  | 'app_update_store_opened'
  | 'app_update_gate_cleared'
  // An internal build testing the update screen (lib/app-version/gate-simulation.ts).
  // Separate from the events above so a test never counts as a real block.
  | 'app_update_gate_test'
  // Auth events
  // `signup_completed` (renamed from `user_signed_up`) is the single signup
  // conversion event. Since SBA-13 the SERVER sends it, once per new profile
  // for every sign-in method (process-analytics-person, `source:
  // 'server_profile_insert'`); the app no longer does. Kept in this union for
  // the taxonomy. The `auth_signup_*` events below are diagnostic detail on
  // how a registration attempt ended — keep them distinct.
  | 'signup_completed'
  | 'user_logged_in'
  | 'user_logged_out'
  | 'email_verified'
  // Registration lifecycle. `signup_completed` above stays the single conversion
  // event; these describe HOW a registration attempt ended so a future
  // "new users can't get in" report is traceable without a device in hand.
  // Deliberately NOT one event per auth stage — the per-stage traces stay
  // local (see lib/utils/auth-diagnostics.ts) to avoid drowning PostHog.
  //
  // No `auth_signup_success`: it fired ~1:1 alongside the old client
  // `signup_completed` for the clean-registration branch (confirmed live in
  // PostHog). Retired 2026-09-13. The session/confirmation outcomes below
  // stay, since the server signup event cannot see them.
  | 'auth_signup_started'
  | 'auth_signup_failed'
  // Registration succeeded but the immediate sign-in that follows it did not,
  // so the account exists with no session. The user is NOT in the app.
  | 'auth_signup_session_failed'
  // The backend created the account without an active session because email
  // confirmation is required.
  | 'auth_signup_requires_confirmation'
  // A sign-in tap was rejected locally (CAPTCHA required / lockout active)
  // before any request was made. Previously invisible — the user experiences
  // it as "the Sign In button stopped working".
  | 'auth_signin_blocked'
  // Email-code (OTP) sign-in for accounts that already exist — mainly the ones
  // website checkout creates with no password (user_metadata.source =
  // 'bounty_checkout_web'). See lib/auth/email-code-sign-in.ts. All carry
  // `method` and `source`; none carries the email address.
  //   detected → sign-up got 409 email_already_registered
  //   sent     → Supabase accepted signInWithOtp
  //   verified → verifyOtp returned a session (`account_origin` says whether
  //              website checkout made the account)
  //   failed   → send or verify was rejected (`stage`, `error_code`)
  | 'auth_existing_account_detected'
  | 'auth_otp_sent'
  | 'auth_otp_verified'
  | 'auth_otp_failed'
  // Onboarding funnel — see app/onboarding/*. Fired in order for a fresh
  // signup: welcome_viewed -> role_selected -> auth_started -> auth_completed
  // -> style_step_viewed -> (style_selected)* -> profile_step_viewed ->
  // (profile_submitted | step_skipped)* -> completed
  | 'onboarding_welcome_viewed'
  // Exactly one of these per visit to the onboarding route group, from its
  // layout (lib/analytics/onboarding-entry.ts): `onboarding_started` the first
  // time a journey reaches a step, `onboarding_resumed` on a later visit in a
  // new app process. Both carry `entry_point` (the step reached),
  // `authenticated` and `intent`. Before 2026-10-26 the onboarding gate fired
  // them, which the welcome and sign-up entry paths skip, so earlier counts
  // cover ~13% of entrants and are mostly re-entries: split on that date.
  | 'onboarding_started'
  | 'onboarding_resumed'
  // Canonical: the user picked poster / hunter intent (was `onboarding_role_selected`).
  | 'role_selected'
  // "How did you hear about Bounty?" (hooks/useAcquisitionQuestion.ts). All
  // carry `surface`: 'onboarding' (app/onboarding/heard-about.tsx) or
  // 'first_post' (the post-publish confirmation, a second chance for someone
  // who gave no answer in onboarding). `answered` also carries `source`, the
  // self-reported value, and fires on the tap: the saved row is in
  // public.acquisition_self_reports. Never a stand-in for install_source.
  | 'acquisition_question_shown'
  | 'acquisition_question_answered'
  | 'acquisition_question_skipped'
  // Fired by app/onboarding/welcome.tsx. `variant` was 'poster_first' for the
  // role-CTA design (formerly the 'test' arm of the now-concluded
  // 'welcome-page-redesign' PostHog experiment — the 'control' layout it was
  // compared against was deleted 2026-08-24); it's 'carousel' for the
  // swipeable-carousel redesign that replaced it, which dropped pre-auth role
  // selection in favor of WelcomeCarousel.tsx's fixed Sign Up / Log In footer.
  | 'first_screen_viewed'
  | 'first_screen_proof_impression'
  | 'first_screen_cta_tapped'
  | 'first_screen_how_it_works_tapped'
  // One per slide the welcome stage rotates to (WelcomeCarousel.tsx). The
  // stage rotates on a timer and can't be swiped, so this measures dwell time
  // on the screen, NOT engagement with any particular slide — every visitor
  // who lingers emits the same slides in the same order.
  | 'first_screen_carousel_slide_viewed'
  // Historical only — fired by the "Get started" CTA of the now-deleted
  // 'onboarding-skip-role-selection' test arm. No longer emitted; kept so
  // past events remain queryable under this type.
  | 'onboarding_role_selection_skipped'
  | 'onboarding_intent_switched'
  | 'onboarding_login_tapped'
  // Sign Up tap on the carousel redesign's fixed footer (WelcomeCarousel.tsx)
  // — role-agnostic, since intent is no longer picked on this screen.
  | 'onboarding_signup_tapped'
  // Sign-in screen rendered its intent-aware "why sign in / what's next" line
  // to a visitor who picked a role but hasn't authenticated yet.
  | 'onboarding_signin_context_shown'
  // The post-role-selection screen (app/onboarding/username.tsx, framed as
  // Sign Up) offers an explicit way out for a visitor who already has an
  // account — this fires when they take it.
  | 'onboarding_signin_link_tapped'
  | 'onboarding_auth_started'
  | 'onboarding_auth_completed'
  | 'onboarding_style_step_viewed'
  | 'onboarding_style_selected'
  // Standalone location step (app/onboarding/location.tsx), which sits between
  // the style step and role select. The _granted/_denied pair below is shared
  // with the hunter branch's own location prompt in details.tsx, so query them
  // with the `source` property when you need to tell the two apart.
  | 'onboarding_location_step_viewed'
  | 'onboarding_location_step_answered'
  // Poster profile step (app/onboarding/poster-profile.tsx), after role select.
  | 'onboarding_poster_profile_viewed'
  | 'onboarding_poster_avatar_uploaded'
  | 'onboarding_poster_profile_saved'
  | 'onboarding_profile_step_viewed'
  | 'onboarding_profile_submitted'
  | 'onboarding_step_skipped'
  | 'onboarding_bounty_posted'
  | 'onboarding_bounty_posted_screen_shown'
  // RENAMED from 'onboarding_bounty_accepted' (2026-08). It fires when the
  // HUNTER's sample application is submitted — nothing "accepts" anything
  // here (no poster action occurred). The old name collided with the
  // genuinely poster-side `application_accepted` fired from
  // hooks/useAcceptRequest.ts, which measures a completely different funnel
  // step. Flagging in case a dashboard still queries the old name.
  | 'onboarding_bounty_applied'
  | 'onboarding_application_submitted_screen_shown'
  | 'onboarding_completed'
  // Settings — fired when a user changes a display/layout preference after
  // onboarding, so it can be compared against the onboarding-time choice.
  | 'settings_bounty_format_changed'
  // Hunter discovery step (part of onboarding_profile_step_viewed with
  // intent=hunter) — see HunterLocationPrompt.tsx / HunterSampleBountyScreen.tsx.
  // One of granted/denied fires per "Use my location" tap; zip_searched fires
  // per ZIP submission; exactly one of nearby_bounties_shown/no_nearby_bounties
  // fires once a search resolves; online_bounties_viewed fires whenever the
  // online/remote fallback is shown (skip, denial, or the "Browse Online
  // Bounties" CTA).
  | 'onboarding_location_permission_granted'
  | 'onboarding_location_permission_denied'
  | 'onboarding_zip_searched'
  | 'onboarding_nearby_bounties_shown'
  | 'onboarding_no_nearby_bounties'
  | 'onboarding_online_bounties_viewed'
  | 'onboarding_notify_me_requested'
  // Unserviceable region (app/onboarding/waitlist.tsx): shown when the
  // onboarding location step geocodes to a country outside
  // SERVICEABLE_COUNTRY_CODES (lib/utils/serviceable-region.ts).
  // waitlist_captured fires once per successful email submit and is the
  // ONLY event allowed to carry an email: it goes to PostHog alone, as the
  // person property `waitlist_email` via $set (see trackEvent's
  // `setPersonProperties` option) so a PostHog destination can notify the
  // owner. It never reaches HeyCatch or Sentry breadcrumbs.
  | 'unserviceable_region_shown'
  | 'unserviceable_region_continued'
  | 'waitlist_captured'
  // Moments Queue — post-onboarding contextual activation prompts, see lib/moments/*
  // Funnel order for one moment instance: moment_event_enqueued (the real
  // business event that made it eligible) -> moment_shown (presented) ->
  // exactly one
  // of moment_accepted/moment_dismissed/moment_snoozed/moment_skipped ->
  // (accepted only) moment_completed, or moment_expired if it was shown
  // maxShownCount times without ever being resolved.
  | 'moment_event_enqueued'
  | 'moment_shown'
  | 'moment_dismissed'
  | 'moment_snoozed'
  | 'moment_accepted'
  | 'moment_completed'
  | 'moment_skipped'
  | 'moment_expired'
  // Identity verification (Stripe Connect KYC).
  //
  // `identity_onboarding_started` fires each time the payout-setup screen opens
  // the hosted Stripe onboarding (including retries). `identity_onboarding_outcome`
  // fires once the flow reaches a terminal state, carrying the derived `outcome`
  // (success | pending | action_required | cancelled | verify_error) plus the
  // eligibility booleans. Together they give the funnel a start, a failure, and
  // an outcome — previously only `identity_verified` (the success case) was
  // visible, so a blocked flow left no signal.
  // `finalizeMs` is the time from the browser return (or a manual retry) to
  // the outcome, i.e. how long the user saw "Finalizing…".
  // Onboarding payout-setup step (app/onboarding/payouts.tsx), the screen that
  // sits between role selection and the founder note for hunters (posters skip it). `payout_setup_started`
  // means the user tapped Create Stripe Account and is being handed to the
  // hosted flow — the identity_* events above then take
  // over and report what happened there. `payout_setup_skipped` is the
  // "I'll do this later" exit, which is the number that says whether payouts
  // belong this early in the funnel at all.
  | 'payout_setup_started'
  | 'payout_setup_skipped'
  // "Using Venmo or Cash App?" help sheet (components/payout-destination-help.tsx),
  // reachable from the onboarding payout step and from Payout Methods; both
  // events carry `surface: 'onboarding' | 'payout_methods'`. `payout_help_opened`
  // fires once per presentation. `payout_help_option_selected` fires only when
  // the choice changes, carrying `destination: 'venmo' | 'cash_app' | 'bank'`;
  // the sheet opens on Venmo, so reading only the Venmo steps leaves no
  // selection event.
  | 'payout_help_opened'
  | 'payout_help_option_selected'
  // Founder-note interstitial (app/onboarding/founder-note.tsx), shown right
  // after the payout step on every path out of it. It asks for nothing, so
  // the gap between viewed and continued is purely how many people abandon
  // the funnel on a screen that only costs them a tap.
  | 'founder_note_viewed'
  | 'founder_note_continued'
  | 'identity_onboarding_started'
  | 'identity_onboarding_outcome'
  | 'identity_submitted'
  | 'identity_verified'
  // Posting funnel — the canonical drop-off funnel for "does a published
  // bounty actually have money escrowed at publish". Fired from BOTH posting
  // surfaces (app/screens/CreateBounty/* and the onboarding poster branch in
  // app/onboarding/details.tsx) so the two can be analysed as one funnel;
  // every event carries `surface: 'create_flow' | 'onboarding'`.
  //
  // Happy path, in order:
  //   bounty_started -> category_selected -> amount_set -> payment_attached
  //   -> bounty_submitted -> bounty_published -> first_submission_received
  //
  // `category_selected` is genuinely optional (the category step allows skip),
  // so treat it as an informational step rather than a required funnel stage.
  //
  // NOTE ON `payment_attached`: under payment architecture v1 (the only one
  // that has ever run in production) money is reserved from the poster's
  // pre-loaded custodial wallet balance by the `fn_reserve_bounty_escrow` DB
  // trigger at INSERT time. So this event means "funds are confirmed
  // available to cover this amount" — either the existing balance already
  // covered it (`source: 'existing_balance'`) or a deposit just succeeded
  // (`source: 'deposit'`). It is NOT a card authorization.
  //
  // `first_submission_received` is emitted by the HUNTER's client when their
  // application is the first one on that bounty, so its distinct_id is the
  // hunter, not the poster. Join it to `post_published` on `bountyId` rather
  // than treating it as a person-level funnel step.
  //
  // `post_started` MEANS: the poster demonstrated intent to create a bounty
  // by interacting with the composer — focusing the title field, editing the
  // draft, advancing a step, or attempting to publish. The emitting property
  // `trigger` says which. It fires at most once per composer instance.
  //
  // It explicitly does NOT mean any of: tapping the Post tab, tab focus,
  // screen mount, navigating into the composer, returning to it, an app
  // resume, a re-render, or the composer UI merely being on screen.
  //
  // That distinction is not hypothetical. Until 2026-08-24 this event fired
  // from the composer's mount effect, and the host screen mounts the composer
  // whenever the Post tab is selected — so every pass through the tab bar
  // produced a post_started + post_abandoned pair. Production over the 30
  // days to 2026-08-24: 1253 post_started against 61 post_published, a MEDIAN
  // of 0.91s between start and abandon, 879 of 1072 pairs under 3 seconds,
  // 100% of post_step_abandoned in `exit_method: 'tab'`, and single sessions
  // reaching 29 and 35 "composer opens" without one keystroke. Anything
  // comparing across that boundary must split on 2026-08-24 — the event's
  // denominator changed meaning, so pre-fix conversion rates are not
  // comparable to post-fix ones.
  //
  // `post_abandoned` is the exact mirror: it fires only when a composition
  // that produced a post_started ends without a publish, so start/abandon
  // stay 1:1 per genuine composition. A composer torn down without any
  // interaction produces NEITHER. Both surfaces (create_flow and onboarding)
  // follow this contract — see the note above the shared funnel.
  // Canonical: first genuine interaction with the composer (was `post_started`).
  | 'bounty_started'
  | 'post_step_viewed'
  | 'category_selected'
  | 'amount_set'
  | 'payment_attached'
  // Canonical: the poster committed a publish attempt (tapped "Post Bounty").
  // Fires once per create attempt, BEFORE the create/escrow round-trip, so
  // `bounty_published ÷ bounty_submitted` is the publish success rate.
  | 'bounty_submitted'
  | 'first_submission_received'
  | 'post_abandoned'
  // Post-flow "graveyard" funnel (2026-08 Part C spec) — a finer-grained,
  // per-step drop-off funnel layered ON TOP OF (not replacing) the posting
  // funnel above: post_flow_started/post_step_completed/post_step_abandoned/
  // bounty_published add step timing (seconds_on_step/seconds_total) and an
  // exit_method breakdown that post_started/post_abandoned/post_published
  // don't carry. `post_step_viewed` is shared — this spec's step_index/
  // step_name/variant properties are added onto the SAME event above rather
  // than duplicated under a new name.
  //
  // Currently wired for the control arm only (the existing 6-step flow in
  // app/screens/CreateBounty/index.tsx) — `variant` is hardcoded 'control'
  // until a second arm exists to compare against. The key ratio this funnel
  // exists to expose: bounty_published ÷ post_flow_started.
  //
  // `post_flow_started` fires only for a mount that a call site attests was
  // caused by a deliberate "Post a bounty" tap (see CreateBountyFlowProps'
  // `deliberateTap`) — NOT for every time the composer happens to render,
  // which also includes plain bottom-nav tab focus and (on the legacy
  // app/tabs/postings-screen.tsx route, still reachable from moments —
  // see lib/moments/registry.ts) a default-selected tab nobody tapped into.
  // Counting those mounts inflated the denominator without any matching
  // engagement, so `bounty_published ÷ post_flow_started` understated
  // conversion. `post_field_focused` (below) is the composer-engagement
  // signal to pair it with — it fires on the first real interaction
  // (the title field's first focus) regardless of how the poster arrived.
  //
  // NOTE: `deliberateTap` gates this event but NOT `post_started`, and the
  // two answer different questions. A bottom-nav Post-tab press IS a
  // deliberate tap, so post_flow_started still counts tab traffic by design
  // — it measures "arrived at the composer on purpose". Production bears
  // this out: 353 post_flow_started against 44 post_title_typed since it
  // shipped. `post_started` is the stricter, intent-based denominator; use
  // post_flow_started for entry attribution and post_started for
  // composition conversion, and don't substitute one for the other.
  //
  // `post_step_abandoned` fires for ANY mounted flow torn down without a
  // publish, matching post_flow_started's mount-level denominator. It
  // carries `composer_started` (boolean) so incidental tab teardowns can be
  // filtered out at query time. Its `exit_method` is a residual bucket —
  // 'tab' is the default whenever no explicit exit path was taken, which in
  // practice is nearly always, so treat 'tab' as "unattributed teardown"
  // rather than an observed user action. `post_abandoned` carries the same
  // `exit_method`, but only ever for a real composition — that is the one
  // to trust.
  //
  // Field attribution (added 2026-10-26, see
  // app/screens/CreateBounty/postStepFields.ts): `last_field` is the field the
  // poster last focused or edited ('none' when they touched nothing, as 214 of
  // the 267 people with an all-time abandon on the postings screen did in
  // every abandon they had), `fields_touched` every
  // field edited, and `incomplete_fields` the required fields on the exit
  // step that would still have blocked them. Earlier events have none of the
  // three, so split on that date.
  //
  // `tab_change_source` (added 2026-12-24, on both post_step_abandoned and
  // post_abandoned) says what caused an `exit_method: 'tab'` exit: 'tap' (the
  // tab bar), 'swipe' (a drag on the shell's pager), 'programmatic' (the app
  // itself: a CTA, a back button, a link), 'unknown' outside the tab shell,
  // and 'none' for any other exit_method.
  // Canonical: composer reached on purpose (was `post_flow_started`).
  // "On purpose" includes every settled visit to the Post tab, so it is not
  // intent by itself: split on `entry_kind` (tab_visit | post_onboarding |
  // cta | resume | deep_link; lib/analytics/composer-entry.ts; added
  // 2026-12-03). `role` is always the constant 'poster' (the composer's
  // side, kept because saved insights filter on it); the person's own
  // profiles.primary_role is `user_role` ('none' before the profile loads).
  | 'composer_opened'
  | 'post_field_focused'
  // Fired when a poster opens a contextual help tooltip in the composer (e.g.
  // the marketplace-term tooltips on the Task step). Carries `surface`,
  // `step_index`, and `term` so help engagement can be paired with the shared
  // `post_step_viewed` step funnel WITHOUT adding a step to it.
  | 'post_help_opened'
  // The "Continue your post" prompt (app/screens/CreateBounty/ResumeDraftBanner)
  // shown when a poster comes back to the composer with a saved draft that is
  // past step 1. One event; `action` is 'shown', 'continued' (jumped to
  // `to_step`) or 'dismissed'. A prompt that disappears because the poster
  // started editing step 1 instead sends nothing further, so
  // shown − continued − dismissed is the "ignored" bucket.
  // `surface: 'app_open'` is the same prompt as a sheet on the next app open
  // after a tab switch away from a draft (app/hooks/useResumeComposerPrompt.ts);
  // 'continued' there opens the composer on the Task step.
  | 'post_resume_prompt'
  | 'post_step_completed'
  | 'post_step_abandoned'
  | 'post_title_typed'
  // Composer drop-off detail (2026-11-08), all from
  // app/screens/CreateBounty/composerTelemetry.ts.
  //
  // `post_next_tapped`: every tap of a pre-publish step's Next. `blocked: true`
  // means the tap did not advance: Next was disabled, a request was in flight
  // (`missing_field: null`), or validation refused it on tap. Step 2 resolves a
  // typed address first, so its event fires when the outcome is known.
  // `post_title_first_typed` / `post_detail_typed`: first onChangeText of the
  // title / "What exactly, and when?" field per flow instance. Not
  // `post_title_typed`, which despite its name fires on leaving step 1.
  // `post_validation_shown`: a blocking message or hint first appeared, at most
  // once per field and rule per flow instance, and only once a title exists.
  | 'post_next_tapped'
  | 'post_title_first_typed'
  | 'post_detail_typed'
  | 'post_validation_shown'
  // A "When do you need it?" chip under step 1's details
  // (app/screens/CreateBounty/quick/whenChips.ts). `chip` is the chip id,
  // `details_length_after` the trimmed details length after the tap. Never
  // the text. Not `post_chip_tapped`, which counts template taps. `result` is
  // what the tap did: 'set', 'changed', 'already_set' (a second tap on the
  // chosen chip) or 'typing' ("I'll say a time").
  | 'post_when_chip_tapped'
  // "Remove" beside the chosen time: `chip`, `details_length_after`.
  | 'post_when_removed'
  // A template tapped over a title the poster wrote asks before replacing it.
  // `action` is 'shown', 'kept' or 'replaced'; `template_id`. Never the title.
  | 'post_template_replace_prompt'
  // Canonical terminal event for a live bounty. `post_published` (the old
  // posting-funnel terminal) was folded into this on 2026-08-28 — the two
  // used to BOTH fire on every create_flow publish, which was a duplicate.
  | 'bounty_published'
  // NOT YET WIRED — no UI exists for these today. The redesigned fast-path
  // flow they belong to (category chips on the title step, a price-anchor
  // display sourced from historical bounty amounts per category, and a
  // post-publish "add detail" surface for photos/time/address/notes deferred
  // off the critical path) hasn't been built. Wire these up alongside that
  // work rather than faking them now.
  | 'post_chip_tapped'
  | 'post_price_anchor_shown'
  | 'post_publish_detail_added'
  // Posting funnel — the two ways a priced bounty becomes a $0 one. These
  // exist to size the single biggest known leak: posters who choose an amount
  // and then publish for free instead. Both carry `previousAmount` so
  // "set a price, then bailed" is separable from "never wanted to pay".
  | 'post_switched_to_honor'
  | 'post_funding_skipped_to_honor'
  // Fired when a poster taps a preset amount that exceeds their wallet
  // balance and the UI refuses to apply it — a dead end with no in-flow way
  // to add funds. Sizes how often the amount step is unusable.
  | 'post_amount_blocked_by_balance'
  // SBA-05: a first-time poster was asked to save a card before "Post Bounty"
  // (hooks/usePostingCardGate.ts). One event; `outcome` is 'prompted' (the
  // card sheet opened), 'saved' (a card appeared and publishing continued) or
  // 'dismissed' (the sheet closed with no card, nothing published). New
  // concept: no existing event means "asked for a card at post".
  | 'posting_card_required'
  // Bounty events
  | 'bounty_created'
  | 'bounty_queued'
  // Optional details (photos, location, schedule) added to an ALREADY-LIVE
  // bounty from the two-step flow's confirmation screen. Measures how many
  // posters enrich a bounty after publishing versus leaving it bare.
  | 'bounty_details_added'
  | 'bounty_viewed'
  // Canonical: the POSTER accepted a hunter's application (open -> in_progress),
  // fired from hooks/useAcceptRequest.ts. Was `bounty_claimed` + `bounty_accepted`
  // (a dual-emit) — de-duped into one event on 2026-08-28. Distinct from the
  // hunter-side `application_*` funnel below (different actor, different stage).
  //
  // Trust/selection-quality properties added 2026-09-14 (hunterVerified,
  // hunterCompleted, hadMessage, trustTier, applicantCount,
  // profileViewedBeforeAccept) so acceptance can be broken down by hunter
  // trust signal without joining back to bounty_requests/profiles state that
  // has since moved on. `profileViewedBeforeAccept` reads a session-only flag
  // (lib/analytics/sessionFlags.ts) set when the poster opened this specific
  // hunter's profile from the applicant list for this bounty -- it is a
  // same-session signal, not a lifetime one.
  //
  // `applicant_distance_mi` (2026-10-19, SBA-02): the whole-mile distance the
  // server stamped on the application (bounty_requests.distance_mi). 0 = under
  // 1 mile; omitted for an online job, unknown location, or a pre-column fetch.
  | 'application_accepted'
  // The POSTER declined an applicant without accepting them
  // (hooks/useRejectRequest.ts). `reason` is OMITTED, never inferred: there is
  // no reason-capture UI on the decline confirmation (Cancel / Decline only),
  // so a `reason` value would be fabricated. Add the property only if a real
  // reason-picker ships.
  | 'application_declined'
  // ---- Acceptance root cause (2026-11-05) ----------------------------------
  // Splits every unaccepted application into exactly one bucket:
  //   never viewed                 -> no application_viewed
  //   looked and left              -> application_dismissed
  //   looked and passed            -> application_declined
  //   tried to hire, payment stopped it -> accept_blocked_by_payment
  //   hired                        -> application_accepted
  // All join on `application_id` (snake_case, as on application_accepted).
  // Shared props: lib/analytics/application-view.ts buildApplicationEventProps
  // (bounty_id, application_id, hunter_id, applicant_count,
  // application_age_hours, hunter_verified, hunter_completed, has_message,
  // applicant_distance_mi, is_for_honor, amount, trustTier).
  //
  // The POSTER had a pending application on screen. `surface`:
  //   inbox_list    -- a row in Inbox > My Bounties, >=50% visible for 250ms,
  //                    only while the Inbox tab and My Bounties segment are
  //                    showing. Once per application per app session.
  //   requests_list -- an ApplicantCard on the legacy postings-screen Requests
  //                    tab. Same rules.
  //   bounty_thread -- the application opened on its own (Accept / Pass).
  //                    Once per visit (foreground stretch on the thread).
  // `first_view_this_session` is true for the first view of that application
  // on any surface this session. Replaces `applicant_list_viewed` (retired
  // 2026-11-05): that fired per BOUNTY whenever the list rendered, including
  // while the Inbox sat preloaded off-screen next to Wallet, so it overstated
  // views. Fired from hooks/useApplicationListViews.ts and
  // hooks/useApplicationDecisionVisit.ts.
  | 'application_viewed'
  // Focus-first My Jobs and job workspaces (both sides). Additive; nothing
  // is retired. `featured_job_viewed`: the job My Jobs features changed while
  // the tab is showing (once per job per visit; `reason` auto|manual).
  // `job_switcher_opened`: the "Switch" sheet opened. `job_switched`: a job
  // was picked there. `workspace_primary_tapped`: the pinned next step on a
  // job workspace was tapped (`screen_id` = the handoff's id, e.g. "C",
  // "H.7"; `action` = the action key). Fired from app/tabs/my-jobs-screen.tsx
  // and lib/services/focus-analytics.ts.
  | 'featured_job_viewed'
  | 'job_switcher_opened'
  | 'job_switched'
  | 'workspace_primary_tapped'
  // From posting to managing (docs/analytics/POST_TO_MANAGE_FUNNEL.md).
  // `posted_confirmation_viewed`: "Your bounty is live." came on screen after
  // the celebration, once per bounty. `posted_confirmation_tapped`: what they
  // did there (`action`: manage | see_applicants | add_detail | post_another).
  // Viewed with no tap is the abandoned handoff; there is no event for it.
  // `job_workspace_viewed`: the poster's page for one bounty came on screen,
  // once per stage per visit; `just_posted` separates the visit the composer
  // opened from the poster coming back on their own.
  | 'posted_confirmation_viewed'
  | 'posted_confirmation_tapped'
  | 'job_workspace_viewed'
  // The POSTER opened a pending application in the bounty thread and left
  // (`trigger`: 'leave' = back/unmount, 'background' = app backgrounded)
  // without accepting, passing or messaging. `dwell_ms` = time on it, to the
  // nearest 100ms. Implicit counterpart of `application_declined` (explicit
  // Pass); retires nothing. Never fires when the application stops being
  // pending while open, nor after the poster engaged in that mount (an Accept
  // that backgrounds for Apple Pay is measured by the pay-gate events).
  // hooks/useApplicationDecisionVisit.ts.
  | 'application_dismissed'
  // The POSTER opened a conversation with an applicant WITHOUT accepting them
  // (the "Ask a question" action on ApplicantCard). Sizes P0-02: accepting used
  // to be the only way to talk to a hunter, so a poster had to commit
  // irreversibly to a stranger they could not question. Join to
  // `application_accepted` on bountyId to see whether asking first converts.
  | 'applicant_question_opened'
  // Canonical: work on an accepted bounty has begun. Emitted alongside
  // `application_accepted` once the server confirms the in_progress transition.
  | 'work_started'
  // Canonical: the hunter submitted completed work for the poster's review
  // (completion_submissions insert). Fired from lib/services/completion-service.ts.
  | 'completion_submitted'
  // `bounty_completed` fires from 3 real completion paths (payout release,
  // manual mark-complete, and poster approving a submitted-work review) plus
  // the hunter application funnel below carries `is_onboarding_demo` on every
  // event so tutorial completions (there is no fixed demo bounty — see
  // `application_started` below) never contaminate a real liquidity metric.
  | 'bounty_completed'
  // Ratings/reviews loop (post-completion prompt in poster-review-modal.tsx
  // and app/postings/[bountyId]/review-and-verify.tsx, plus the 24h
  // fn_remind_pending_hunter_ratings reminder deep-linking back to the same
  // step). `rating_submitted` fires on every successful rating (with or
  // without a comment); `review_submitted` fires additionally when the
  // submission included written text. `role` is always 'poster' today --
  // this repo has no hunter-rates-poster UI (see
  // 20260914150000_ratings_completion_loop.sql's header comment on why).
  | 'rating_prompt_shown'
  | 'rating_submitted'
  | 'rating_skipped'
  | 'review_submitted'
  | 'bounty_cancelled'
  // The poster answered a hunter's cancellation request. `answer` is 'refund'
  // (accept: escrow back, bounty cancelled), 'reopen' (hunter released, bounty
  // open again with escrow kept, #1112) or 'reject' (hunter keeps the job).
  // Fired by lib/services/cancellation-service.ts once the answer is saved.
  | 'cancellation_request_answered'
  // Fired once the server has marked a bounty 'deleted'. `source_screen` is
  // where it was taken down from, `minutes_since_posted` its age,
  // `within_60m` and `is_first_bounty` find the first posters worth a personal
  // follow-up (server record: public.first_poster_recoveries). The last three
  // are null when they couldn't be read. (Until 2026-12-24 it carried only the
  // bounty id, though this comment said otherwise.)
  | 'bounty_deleted'
  // Bounty browse/discovery events — see docs on the supply-vs-plumbing
  // question these resolve. `bounty_list_viewed` fires whenever a
  // list/feed/map of bounties renders with results (including zero — the
  // empty case is the most informative outcome, so it is NOT filtered out).
  // `bounty_search` fires when a bounty search query resolves; it carries
  // `query_length`, never the raw query text (PII risk).
  | 'bounty_list_viewed'
  // A new open bounty reached the feed over Realtime. `latency_ms` is the
  // device's receive time minus the row's created_at (the database clock), so
  // it includes any device clock skew: read it as a distribution, not per
  // event. `outcome` says what the feed did with it (rendered / pill / out of
  // radius / filtered / read_back). See components/bounty-feed.tsx.
  | 'feed_realtime_insert_received'
  | 'bounty_search'
  // Search's "Need this done? Post it as a bounty" card, offered when a
  // query of 3+ words reads like a job request (lib/utils/search-post-fallback.ts).
  // `search_post_cta_shown` fires each time the card appears or switches
  // between its zero-results and under-results forms; `search_post_cta_tapped`
  // on "Post this". Both carry query_length, had_zero_results and
  // entry_point ('search_fallback'), never the query text.
  | 'search_post_cta_shown'
  | 'search_post_cta_tapped'
  // Canonical hunter application funnel — application_started (Apply tapped) ->
  // application_submitted (insert succeeded) or application_failed.
  // Renamed from bounty_claim_started / bounty_claim_submitted / bounty_claim_failed
  // on 2026-08-28. `application_withdrawn` fires when the hunter retracts a
  // still-pending application (postings-screen / inbox-screen).
  // `is_onboarding_demo` is MANDATORY on all four and on `bounty_completed`.
  //
  // There is no fixed "demo bounty" — the onboarding hunter tutorial applies
  // to a real, live, randomly-selected open bounty (see
  // app/onboarding/details.tsx:handleApplyToSample), so `is_onboarding_demo`
  // cannot be derived from the bounty ID. It is instead set by the calling
  // surface: `false` from the two real apply screens
  // (components/bountydetailmodal.tsx, app/bounty/[id]/public.tsx), `true`
  // from the onboarding tutorial. Same convention as the posting funnel's
  // `surface: 'create_flow' | 'onboarding'` property above.
  | 'application_started'
  | 'application_submitted'
  | 'application_failed'
  | 'application_withdrawn'
  // `application_discarded` fires when the hunter removes a rejected
  // application from their list so it stops cluttering the in-progress tab
  // (postings-screen / inbox-screen). Distinct from `application_withdrawn`,
  // which only applies to still-pending applications.
  | 'application_discarded'
  // Payment events
  | 'payment_initiated'
  | 'payment_completed'
  // `payment_failed` is the single payment-failure event. Every emit site
  // spreads failureEventProps() (lib/utils/stripe-error.ts), so group by
  // `flow` (which money flow: wallet_deposit, bounty_publish, accept_funding,
  // escrow_release, cancel_refund, dispute, payout, apple_pay; required by
  // trackEvent's types since 2026-12-03, absent before) + `error_code` +
  // `stage`. Radar blocks also arrive server-side as `payment_blocked`
  // (source 'stripe_webhook'; supabase/functions/_shared/payment-blocked-event.ts). No `payment_error`: it fired 3ms after
  // `payment_failed` for the same failure and double-counted every decline.
  // Retired 2026-09-25.
  | 'payment_failed'
  | 'payment_security_warning'
  | 'payment_sca_required'
  | 'payment_method_removed'
  | 'payment_method_saved'
  // Fired when the Apple Pay button is tapped but isApplePaySupported()/the
  // native SDK reports Apple Pay as unusable, so the tap dead-ends before any
  // backend call — otherwise invisible in analytics (see hooks/use-wallet-deposit.ts).
  | 'apple_pay_unavailable'
  | 'escrow_funded'
  | 'escrow_released'
  // v3 settlement is async: releaseFn resolves once Stripe accepts the
  // transfer (release_pending), not once transfer.created confirms it. This
  // is that unconfirmed state — see lib/services/completion-approval.ts.
  | 'escrow_release_pending'
  | 'escrow_refunded'
  // ---------------------------------------------------------------------
  // "Post first, pay at accept" funding
  // (the server decides funding_mode at INSERT; no PostHog flag is read, see
  //  docs/payments/DEFERRED_BOUNTY_FUNDING.md).
  //
  // These do NOT replace the posting/payment events above — they fill the
  // gaps the existing funnel cannot express, because until now "published"
  // and "funded" were the same instant. The measurable funnel is:
  //
  //   post_flow_started            (existing) — poster opened the composer
  //   post_published               (existing) — bounty is live
  //     └ bounty_posted_unfunded   (NEW)      — ...and NO money was captured
  //   bounty_viewed                (existing) — a hunter saw it
  //   first_submission_received    (existing) — a hunter applied
  //   accept_funding_required      (NEW)      — poster tapped Select; a charge is due
  //                                              and the hire sheet opened
  //   accept_funding_started       (NEW)      — a payment sheet opened from it
  //                                              (paymentMethod: card | applePay |
  //                                              paymentSheet | linkCard =
  //                                              add-a-card sheet), or
  //                                              "Confirm & hire" when the balance
  //                                              covers it (paymentRequired: false).
  //                                              Once per sheet, so it can repeat.
  //   payment_sca_required         (existing) — top-up needed 3DS/SCA
  //   payment_completed            (existing) — top-up deposit succeeded
  //   accept_funding_succeeded     (NEW)      — escrow reserved + hunter accepted
  //     └ escrow_funded            (existing, timing:'at_accept')
  //     └ application_accepted     (existing) — the acceptance itself
  //   work_started                 (existing) — bounty is funded AND in_progress;
  //                                              carries fundingMode/variant/
  //                                              amountBucket here (folded in
  //                                              from a short-lived duplicate
  //                                              `bounty_work_started`, removed)
  //   bounty_completed             (existing)
  //
  // Failure/abandon branches:
  //   accept_funding_failed        (NEW) — carries `reason` from
  //                                        classifyAcceptFundingError, never a
  //                                        raw DB/Stripe message
  //   accept_blocked_by_payment    — the hire attempt ended at the payment
  //                                        step with nobody hired. ONCE per gate
  //                                        opening (or per refusal to open).
  //                                        `trigger`: cancel | background |
  //                                        unmount | deposit_unconfirmed |
  //                                        prior_deposit_unconfirmed | left_pending. Also
  //                                        `stage`, `balanceCovers`,
  //                                        `paymentAttempts`, `lastFailureCode`,
  //                                        bounty_id / application_id /
  //                                        hunter_id. A 'background' block can
  //                                        still recover: join to
  //                                        application_accepted on
  //                                        application_id. Replaces
  //                                        `accept_funding_abandoned` (retired
  //                                        2026-11-05), which re-fired on every
  //                                        background and was silent for both
  //                                        unconfirmed-deposit exits.
  //
  // Every event in this block carries `variant` (control | deferred),
  // `fundingMode` ('at_post' | 'at_accept') and `firstBounty`, so the two arms
  // are separable without a join. None of them ever carries a card, token,
  // PaymentIntent, customer id or exact balance — amounts are bucketed by
  // amountBucket() in lib/services/bounty-funding-service.ts.
  | 'bounty_posted_unfunded'
  | 'accept_funding_required'
  | 'accept_funding_started'
  | 'accept_funding_succeeded'
  | 'accept_funding_failed'
  | 'accept_blocked_by_payment'
  // Stripe Phase 2 (payment_architecture_version=2) bounty escrow routing —
  // see lib/utils/payment-architecture.ts. escrow_funded/escrow_released/
  // escrow_refunded above are reused for both architectures (properties
  // carry `architecture: 'v1' | 'v2'`); this event is v2-routing-specific.
  | 'payment_architecture_routed'
  // Payout (withdrawal) events. `payout_failed` means Stripe was actually
  // asked to move money and the attempt failed — see classifyPayoutFailure()
  // in lib/utils/payout-analytics.ts, the single place both withdrawal paths
  // (legacy bank transfer and Connect-native payout/instant-payout) decide
  // which of these three fires. A pre-flight rejection by a Bounty business
  // rule (validation, insufficient balance, disabled payouts, etc.) must
  // fire `payout_rejected`, never `payout_failed` — conflating the two is
  // what made a single hunter's 36 retries against an already-pending
  // withdrawal look like 36 independent provider failures (2026-08-24).
  | 'payout_initiated'
  | 'payout_success'
  | 'payout_failed'
  // The hunter already had a withdrawal in flight (409
  // withdrawal_already_in_progress) and the backend refused to start a
  // second one before ever contacting Stripe. Broken out from
  // `payout_rejected` because it is the single highest-signal case for
  // "duplicate/pending attempt rate" and is expected to fire more than once
  // per underlying pending withdrawal — that repetition is the metric, not
  // a bug in it.
  | 'payout_already_pending'
  // Any other pre-flight business-rule rejection: validation failure,
  // insufficient balance, account not eligible, payouts disabled, no bank
  // account/debit card linked, instant-payout limits, etc. Stripe was never
  // called for this attempt.
  | 'payout_rejected'
  // SetupIntent events
  | 'setup_intent_created'
  | 'setup_intent_confirmed'
  | 'setup_intent_failed'
  // ACH / Financial Connections events
  | 'ach_link_started'
  | 'ach_link_completed'
  | 'ach_link_failed'
  | 'ach_link_cancelled'
  | 'ach_deposit_started'
  | 'ach_deposit_failed'
  // Messaging events
  | 'message_sent'
  | 'conversation_started'
  | 'conversation_viewed'
  // The messenger finished loading with no conversations. Once per visit.
  // Not the My Jobs tab, whose `$screen` name is also 'messages'.
  | 'messages_empty_state_viewed'
  // Admin console: a person marked a first poster's recovery as contacted
  // (components/admin/FirstPosterRecoverySection.tsx). `recovery_id`,
  // `channel`, `hours_since_deleted`. The record itself is
  // public.first_poster_recoveries.
  | 'founder_outreach_completed'
  // Profile events. `profile_viewed` fires from app/profile/[userId].tsx once
  // per mounted profile (guarded so a re-render can't refire it), carrying
  // `source` (e.g. 'applicant_card', 'bounty_dashboard', 'unknown' for the
  // many pre-existing navigation call sites this cutover didn't touch),
  // `isApplicant`, `bountyId` when known, and `hunterId` only when the viewed
  // profile is genuinely being evaluated as a hunter (isApplicant true) --
  // this was declared but never actually captured anywhere before 2026-09-14.
  | 'profile_viewed'
  | 'profile_updated'
  // Own-profile "Stand out to posters" checklist (components/ui/hunter-profile-checklist.tsx).
  // `item` = HunterChecklistItemId, `state` = its state when tapped.
  | 'profile_checklist_item_tapped'
  // Hunter capability layer — self-reported skills, bounty-specific "why me?"
  // pitch, and portfolio work samples. See lib/utils/skill-match.ts,
  // lib/utils/pitch-requirement.ts, lib/services/portfolio-service.ts.
  | 'skill_added'
  | 'skill_removed'
  | 'pitch_started'
  | 'pitch_submitted'
  // Fired when a hunter taps apply on a required-pitch bounty with a pitch
  // still too short — the tap the old disabled button swallowed silently.
  | 'pitch_blocked'
  | 'portfolio_item_added'
  | 'portfolio_item_viewed'
  // Bounty-level trust requirement system — see lib/utils/trust-tier.ts.
  // trust_requirement_set fires when a poster publishes a non-standard-tier
  // bounty; trust_requirement_blocked_apply when an unverified hunter is
  // stopped before applying to a requires_id_verified bounty;
  // verification_started_from_requirement when they follow that prompt's
  // handoff into ID verification.
  | 'trust_requirement_set'
  | 'trust_requirement_blocked_apply'
  | 'verification_started_from_requirement'
  // SBA-02: a hunter with no saved location is asked for a ZIP before
  // applying to in-person work (hooks/useApplyLocationGate.ts). `geocoded`
  // on apply_location_saved = the ZIP's point was saved too, so the
  // application will carry a distance.
  | 'apply_location_prompt_shown'
  | 'apply_location_saved'
  | 'apply_location_prompt_cancelled'
  // Sharing events (bounty + profile) — see lib/utils/share-utils.ts.
  // Funnel per share attempt: {bounty,profile}_shared (share sheet opened)
  // -> exactly one of share_completed/share_cancelled/share_link_copied.
  // deep_link_opened fires app-side when a bountyfinder.app/bounty|profile
  // link (or its custom-scheme equivalent) opens the app, independent of
  // whether that open originated from a share.
  | 'bounty_shared'
  | 'profile_shared'
  | 'share_completed'
  | 'share_cancelled'
  | 'share_link_copied'
  | 'deep_link_opened'
  // A shared job link opened signed out, through to the job itself after
  // signing in or up (components/signed-out-job.tsx, pending-job-link-opener).
  | 'shared_job_viewed'
  | 'shared_job_sign_in_tapped'
  | 'shared_job_opened'
  | 'email_link_opened'
  // Dispute events. Canonical `dispute_started` (was `dispute_opened`) covers
  // BOTH the cancellation-derived dispute and the workflow-stage dispute
  // (createWorkflowDispute previously emitted nothing). `stage` disambiguates.
  | 'dispute_started'
  | 'dispute_resolved'
  // User-lifecycle activation milestones — first time this device sees the
  // user complete the defining action of a role. Emitted (once, AsyncStorage-
  // guarded) from lib/analytics/lifecycle.ts. NOT a running count.
  | 'poster_activated'
  | 'hunter_activated'
  // `profiles.primary_role` actually changed (authProfileService.updateProfile,
  // after the write succeeds). `from` is 'none' when it was empty; `source` is
  // 'onboarding' or 'first_action_inference'. A repeat write of the same value
  // sends nothing. This is the STATED role. The PostHog person property `role`
  // is different: enqueue_analytics_person_snapshot() derives it from behaviour
  // on the server, so a change there does not produce this event.
  | 'role_changed'
  // Someone opened a trust explainer (lib/analytics/trust-content.ts): `topic`
  // is what it covers, `surface` where it was opened from ('unknown' when the
  // entry path didn't say). On /legal/how-it-works, one 'how_it_works' per open
  // plus one per section as it comes on screen.
  | 'trust_content_viewed'
  // Support chat with the Bounty team (PostHog Support, lib/services/
  // support-service.ts). PostHog records the ticket lifecycle itself as
  // `$conversation_ticket_created`, `$conversation_message_received` (from the
  // customer) and `$conversation_message_sent` (from the team), but those carry
  // no app context. These carry `entry_point` (where support was opened),
  // `bounty_id` when opened from a job, and `mode` ('identity' | 'guest'):
  //   support_opened              a support screen was shown (list or new conversation)
  //   support_ticket_created      the first message of a new conversation was accepted
  //   support_message_sent        a follow-up message in an existing conversation was accepted
  //   support_ticket_viewed       a conversation was opened; `unread_count` it had
  //   support_ticket_marked_read  its unread team replies were marked read
  //   support_error               an action failed; `action` and `code` (never the message text)
  // `support_message_received` (a team reply reached the person's push/email)
  // is sent by support-reply-webhook on the server. Guest restore by email is
  // not built (needs an app link path in a native build), so there is no
  // `support_conversation_restored`.
  | 'support_opened'
  | 'support_ticket_created'
  | 'support_message_sent'
  | 'support_ticket_viewed'
  | 'support_ticket_marked_read'
  | 'support_error'
  // Search events
  | 'search_performed'
  | 'filter_applied'
  // Admin — bounty moderation queue. `moderation_action` fires when an admin
  // transitions a listing (properties: from_state, to_state, reason,
  // signal_score, applications); `moderation_alert_viewed` fires when the
  // founder opens an alert from the queue.
  | 'moderation_action'
  | 'moderation_alert_viewed';

export interface AnalyticsProperties {
  [key: string]: string | number | boolean | string[] | null | undefined;
}

/** payment_failed's properties: anything, but `flow` is required. */
export type PaymentFailedProperties = AnalyticsProperties & { flow: PaymentFlow };

// Historically this expanded every property key into both its snake_case and
// camelCase form (so a call site passing `stepTitle` would also emit
// `step_title` AND `steptitle` — the latter from lowercasing an
// already-camelCase key with no underscores to convert, which is not a real
// spelling anyone intended). That silently multiplied every event's property
// count and fragmented PostHog breakdowns across spurious spellings of the
// same field (see the `post_step_viewed` property audit). Call sites now emit
// exactly the property keys they mean; this stays as an identity pass so any
// future normalization need has one obvious place to live.
const normalizePropertyKeys = (properties?: AnalyticsProperties): AnalyticsProperties =>
  properties ? { ...properties } : {};

// HeyCatch's event-property type is Record<string, string | number | boolean | null> —
// narrower than AnalyticsProperties (which also allows string[] and undefined).
// Arrays are joined so the value still reaches the dashboard instead of being dropped.
// Takes Record<string, unknown> rather than AnalyticsProperties because callers
// (e.g. trackEvent's enrichedProperties) legitimately widen fields like `user_id`
// to `string | null`, which AnalyticsProperties' index signature doesn't allow.
const toHeyCatchProperties = (
  properties: Record<string, unknown>
): Record<string, string | number | boolean | null> => {
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      result[key] = value.join(',');
    } else if (value instanceof Error) {
      result[key] = String(value);
    } else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      result[key] = value;
    } else {
      try {
        result[key] = JSON.stringify(value) ?? '[unserializable]';
      } catch {
        result[key] = '[unserializable]';
      }
    }
  }
  return result;
};

class AnalyticsService {
  private initialized = false;
  private userId: string | null = null;

  /**
   * Initialize analytics services. The shared PostHog client in `lib/posthog.ts`
   * is constructed eagerly at import time, so initialization here is mostly a
   * readiness check kept for API compatibility with existing callers.
   *
   * @param _legacyToken - Ignored. Retained so existing callers that pass a
   *   Mixpanel-style token continue to compile. Passing the literal
   *   placeholder `'YOUR_MIXPANEL_TOKEN'` still skips initialization.
   */
  async initialize(_legacyToken?: string): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      if (_legacyToken !== 'YOUR_MIXPANEL_TOKEN' && !isPostHogReady()) {
        // eslint-disable-next-line no-console
        console.warn(
          '[Analytics] PostHog client not ready — events will be dropped until configured'
        );
      }

      this.initialized = true;
    } catch (error) {
      console.error('[Analytics] Failed to initialize:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Identify a user for analytics
   * @param userId - Unique user identifier
   * @param properties - Additional user properties
   */
  async identifyUser(userId: string, properties?: AnalyticsProperties): Promise<void> {
    this.userId = userId;

    try {
      // Identify in PostHog via the shared client.
      try {
        posthogIdentify(userId, properties);
      } catch {
        // ignore — PostHog may not be ready
      }

      try {
        heycatch()?.setIdentity(userId, properties);
      } catch {
        // ignore — HeyCatch may not be ready
      }

      // Set user in Sentry
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.setUser({ id: userId, ...properties });
      } catch {
        // ignore
      }
    } catch (error) {
      console.error('[Analytics] Failed to identify user:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Track an analytics event
   * @param event - Event name
   * @param properties - Event properties
   * @param options.setPersonProperties - PostHog-only person properties sent
   *   as `$set` on this same event (so a destination triggered by it sees
   *   them). Never forwarded to HeyCatch or Sentry; use it for the rare value
   *   that must not leave PostHog, e.g. waitlist_captured's email.
   */
  // payment_failed must say which money flow failed: its properties are
  // required and must carry `flow` (normally by spreading failureEventProps).
  // There is deliberately no overload taking a wide AnalyticsEvent — it would
  // let a `payment_failed` without `flow` through. A caller forwarding an
  // event name it does not know must narrow it first.
  async trackEvent(
    event: 'payment_failed',
    properties: PaymentFailedProperties,
    options?: { setPersonProperties?: AnalyticsProperties }
  ): Promise<void>;
  async trackEvent(
    event: Exclude<AnalyticsEvent, 'payment_failed'>,
    properties?: AnalyticsProperties,
    options?: { setPersonProperties?: AnalyticsProperties }
  ): Promise<void>;
  async trackEvent(
    event: AnalyticsEvent,
    properties?: AnalyticsProperties,
    options?: { setPersonProperties?: AnalyticsProperties }
  ): Promise<void> {
    try {
      // user_id only: the camelCase `userId` twin was retired 2026-11-24 (no
      // saved insight, cohort, action, flag, destination or workflow read it).
      // A caller still passing `userId` (payment_security_warning,
      // payment_sca_required, email_verified) has it folded into user_id, the
      // caller's value used only before identify() has run.
      const { userId: callerUserId, ...normalizedProperties } = normalizePropertyKeys(properties);
      const enrichedProperties = {
        ...normalizedProperties,
        platform: Platform.OS,
        timestamp: new Date().toISOString(),
        user_id:
          this.userId ??
          (typeof callerUserId === 'string' ? callerUserId : null) ??
          (normalizedProperties.user_id as string | null | undefined) ??
          null,
      };

      // Track in PostHog via the shared client. The helper is a no-op when
      // the client hasn't initialized yet (e.g. missing key in Expo Go).
      try {
        posthogCapture(
          event,
          options?.setPersonProperties
            ? { ...enrichedProperties, $set: options.setPersonProperties }
            : enrichedProperties
        );
      } catch {
        // ignore — never let analytics failures bubble up to the caller
      }

      try {
        heycatch()?.trackEvent(event, toHeyCatchProperties(enrichedProperties));
      } catch {
        // ignore — HeyCatch may not be ready
      }

      // Add breadcrumb to Sentry for context (if available)
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.addBreadcrumb({
          category: 'analytics',
          message: event,
          level: 'info',
          data: enrichedProperties,
        });
      } catch {
        // ignore when Sentry is not installed in this runtime
      }
    } catch (error) {
      console.error('[Analytics] Failed to track event:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Update user properties
   * @param properties - User properties to update
   */
  async updateUserProperties(properties: AnalyticsProperties): Promise<void> {
    try {
      try {
        posthogSetPersonProperties(properties);
      } catch {
        // ignore — PostHog may not be ready
      }

      try {
        heycatch()?.setPersonProperties(properties);
      } catch {
        // ignore — HeyCatch may not be ready
      }

      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.setUser({ id: this.userId || undefined, ...properties });
      } catch {
        // ignore
      }
    } catch (error) {
      console.error('[Analytics] Failed to update user properties:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Increment a user property.
   *
   * PostHog does not support atomic client-side increments of person
   * properties (that is a server-side operation). To preserve the analytics
   * signal we capture a dedicated event carrying the property name and delta,
   * which can be aggregated in PostHog insights.
   *
   * @param property - Property name
   * @param value - Value to increment by (default: 1)
   */
  async incrementUserProperty(property: string, value: number = 1): Promise<void> {
    try {
      posthogCapture('user_property_incremented', {
        property,
        increment: value,
        user_id: this.userId,
      });
    } catch (error) {
      console.error('[Analytics] Failed to increment user property:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Track screen view
   * @param screenName - Name of the screen
   * @param properties - Additional properties
   */
  async trackScreenView(screenName: string, properties?: AnalyticsProperties): Promise<void> {
    try {
      const screenProperties = {
        screen_name: screenName,
        ...properties,
      };

      try {
        posthogScreen(screenName, screenProperties);
      } catch {
        // ignore
      }

      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.addBreadcrumb({
          category: 'navigation',
          message: `Screen: ${screenName}`,
          level: 'info',
          data: screenProperties,
        });
      } catch {
        // ignore
      }
    } catch (error) {
      console.error('[Analytics] Failed to track screen view:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Track timing (performance monitoring)
   * @param eventName - Event name
   * @param duration - Duration in milliseconds
   * @param properties - Additional properties
   */
  async trackTiming(
    eventName: string,
    duration: number,
    properties?: AnalyticsProperties
  ): Promise<void> {
    try {
      const normalizedProperties = normalizePropertyKeys(properties);
      const timingProperties = {
        ...normalizedProperties,
        timing_name: eventName,
        timingName: eventName,
        duration_ms: duration,
      };

      try {
        posthogCapture('performance_timing', timingProperties);
      } catch {
        // ignore
      }
    } catch (error) {
      console.error('[Analytics] Failed to track timing:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Reset analytics (on logout)
   */
  async reset(): Promise<void> {
    try {
      this.userId = null;

      try {
        posthogReset();
      } catch {
        // ignore
      }

      try {
        heycatch()?.resetIdentity();
      } catch {
        // ignore — HeyCatch may not be ready
      }

      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.setUser(null);
      } catch {
        // ignore
      }
    } catch (error) {
      console.error('[Analytics] Failed to reset analytics:', error);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const Sentry = require('@sentry/react-native');
        Sentry.captureException(error);
      } catch (_e) {
        // ignore
      }
    }
  }

  /**
   * Flush pending events (useful before app exit)
   */
  async flush(): Promise<void> {
    try {
      await posthogFlush();
    } catch (error) {
      console.error('[Analytics] Failed to flush events:', error);
    }
  }

  /**
   * Get the current user ID
   */
  getUserId(): string | null {
    return this.userId;
  }

  /**
   * Check if analytics is initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }
}

// Export singleton instance
export const analyticsService = new AnalyticsService();
