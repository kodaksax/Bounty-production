import {
  getAccountStatusCopyByMessage,
  getAccountStatusErrorMessage,
} from './account-status-errors';
import { TITLE_VALIDATION_MESSAGES } from './bounty-validation';
import { getUserFriendlyError, type ErrorType, type UserFriendlyError } from './error-messages';

// Only these categories map to fixed copy that reveals nothing about the
// backend, so they're the only ones posting a bounty passes through.
const PASSTHROUGH_TYPES: ErrorType[] = ['network', 'authentication', 'rate_limit'];

const TITLE_MESSAGES: string[] = Object.values(TITLE_VALIDATION_MESSAGES);

/**
 * Raised verbatim by trg_bounties_enforce_posting_quality
 * (supabase/migrations/20261019230000_posting_quality_rules.sql). Matched by
 * inclusion because the relay and API paths wrap the database message.
 */
export const POSTING_RULE_MESSAGES = {
  newAccountOpenLimit:
    'New accounts can have 2 open bounties on their first day. You can post more tomorrow.',
  inPersonDescription: 'In-person bounties need a description of at least 20 characters.',
} as const;

/**
 * bountyService.createBounty's rolling 24-hour cap. Without this it reads as
 * a generic rate limit ("wait a minute"), and posters retry for up to a day.
 */
const DAILY_LIMIT_PATTERN = /Rate limit exceeded: You can only create (\d+) bounties per day/;

/**
 * What a poster sees when publishing a bounty fails.
 *
 * Deliberately an allowlist rather than getUserFriendlyError's best-effort
 * sanitizing: the create path can carry raw database text (function names and
 * signatures, constraint names), API hosts and env var names, and none of that
 * belongs in front of a user. Anything not recognized here gets one general
 * message; the real error still goes to the logs.
 */
export function getBountyPublishError(error: unknown): UserFriendlyError {
  const message =
    typeof (error as any)?.message === 'string' ? ((error as any).message as string) : '';

  // Our own copy, safe and actionable as-is.
  const accountStatus =
    getAccountStatusErrorMessage(error) ?? getAccountStatusCopyByMessage(message);
  if (accountStatus) {
    return { type: 'authorization', ...accountStatus, retryable: false };
  }
  if (TITLE_MESSAGES.includes(message)) {
    return { type: 'validation', title: 'Check Your Title', message, retryable: true };
  }
  // Retrying can't help with any of these limits or rules, so no "Try Again".
  if (message.includes(POSTING_RULE_MESSAGES.newAccountOpenLimit)) {
    return {
      type: 'validation',
      title: 'Daily Limit Reached',
      message: POSTING_RULE_MESSAGES.newAccountOpenLimit,
      retryable: false,
    };
  }
  const dailyLimit = message.match(DAILY_LIMIT_PATTERN);
  if (dailyLimit) {
    return {
      type: 'validation',
      title: 'Daily Limit Reached',
      message: `You can post up to ${dailyLimit[1]} bounties in 24 hours. You'll be able to post again within a day.`,
      retryable: false,
    };
  }
  if (message.includes(POSTING_RULE_MESSAGES.inPersonDescription)) {
    return {
      type: 'validation',
      title: 'Add a Few Details',
      message: 'Say what exactly needs doing, and when, in at least 20 characters.',
      retryable: false,
    };
  }

  const friendly = getUserFriendlyError(error);
  if (PASSTHROUGH_TYPES.includes(friendly.type)) return friendly;

  return {
    type: 'unknown',
    title: "Couldn't Post Bounty",
    message: 'Something went wrong while posting your bounty. Please try again in a moment.',
    action: 'Try Again',
    retryable: true,
  };
}
