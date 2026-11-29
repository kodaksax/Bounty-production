import { FOCUS_POLICY } from './constants/focus-policy';

// Feature flags for phased rollout
export const FOLLOW_FEATURE_ENABLED = false; // Toggle to enable follow/follower functionality
export const HUNTER_CAPABILITIES_ENABLED = false;

// Temporarily disabled: users could bypass authentication entirely from the
// onboarding sign-in screen (app/onboarding/username.tsx) via a "Skip for
// now" link. Product decision to require authentication before continuing
// onboarding. The link itself lives in components/onboarding/SkipAuthLink.tsx
// and is fully wired — flip this back to true to restore it.
export const ONBOARDING_SKIP_AUTH_ENABLED = false;

// The poster's 72-hour review window: "You have until … If you don't
// respond, Bounty reviews it" / "Bounty support is reviewing this"
// (lib/utils/review-deadline.ts, the job pages' deadline lines, and the
// matching dispute-reason help text). One switch: FOCUS_POLICY.reviewWindow
// (lib/constants/focus-policy.ts), so the job pages and the older screens
// can't disagree. On staging the window's cron has been live since
// 2026-10-20 (checked 2026-11-29: last run succeeded, 21 overdue
// submissions queued for support, none approved by it). Set the policy value
// in the release that confirms the same on production (JS-only, OTA-safe).
// (SBA-10, E2E-17)
export const REVIEW_WINDOW_ENABLED = FOCUS_POLICY.reviewWindow !== null;
