/**
 * User-facing words the plain-language standards rule out (say job, helper,
 * offer; "Bounty" the name is fine, "bounty" the noun is not). Shared so every
 * copy test applies the same rule.
 */
export const JARGON = /\b(hunters?|escrow|payouts?|apply|applied|applicants?|ACH|Connect|onboarding|disputes?)\b|\bbounty\b/;

/**
 * Before anyone is hired the poster has just posted a "bounty" that "hunters"
 * can "apply" to, so the app keeps calling it that until the hire (product
 * decision 2026-12-20). The rest of the list still holds.
 */
export const JARGON_BEFORE_HIRE = /\b(escrow|payouts?|ACH|Connect|onboarding|disputes?)\b/;
