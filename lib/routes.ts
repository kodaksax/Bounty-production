// lib/routes.ts - Centralized route name constants for navigation
// Grouped logically by domain; adjust paths if file-based routes move.

export const ROUTES = {
  ROOT: '/' as const,
  // Auth
  AUTH: {
    SIGN_IN: '/auth/sign-in-form',
    SIGN_UP: '/auth/sign-up-form',
    MFA_CHALLENGE: '/auth/mfa-challenge',
    RESET_PASSWORD: '/auth/reset-password',
    UPDATE_PASSWORD: '/auth/update-password',
  },
  // Tabs / main app surfaces
  TABS: {
    BOUNTY_APP: '/tabs/bounty-app', // entry wrapper if directly navigated
    MESSENGER: '/tabs/messenger-screen',
    POSTINGS: '/tabs/postings-screen',
    WALLET: '/tabs/wallet-screen',
    PROFILE: '/tabs/profile-screen',
    SEARCH: '/tabs/search',
  },
  // Messaging
  MESSAGES: {
    // The merged 1:1 thread with a user (every message ever exchanged with
    // them). Both the inbox rows and the profile Message button open this.
    WITH_USER: (userId: string) => `/tabs/messenger/user/${encodeURIComponent(userId)}` as const,
  },
  // Bounty detail flows
  BOUNTY: {
    // Smart router that determines user role and redirects
    DETAIL: (id: string | number) => `/bounty/${id}` as const,
    // Poster's dashboard view
    DASHBOARD: (id: string | number) => `/postings/${id}` as const,
    REVIEW_AND_VERIFY: (id: string | number) => `/postings/${id}/review-and-verify` as const,
    PAYOUT: (id: string | number) => `/postings/${id}/payout` as const,
    // Cancellation and dispute flows
    CANCEL: (id: string | number) => `/bounty/${id}/cancel` as const,
    CANCELLATION_RESPONSE: (id: string | number) => `/bounty/${id}/cancellation-response` as const,
    DISPUTE: (id: string | number) => `/bounty/${id}/dispute` as const,
  },
  // Admin section - Comprehensive routing architecture
  ADMIN: {
    // Root admin dashboard
    INDEX: '/admin',

    /** Today inbox (admin_needs_attention): what is waiting, grouped Now / Today / This week / Watch. The console opens here. */
    TODAY: '/admin/today',
    TODAY_FILTERED: (filter: 'all' | 'liquidity' | 'hired' | 'review' | 'money' | 'checks') =>
      `/admin/today?filter=${filter}` as const,

    // Founder Command Center: marketplace flow, money integrity, live event feed
    COMMAND_CENTER: '/admin/command-center',
    /** Financial integrity queue -- everything anomaly detection found. */
    ANOMALIES: '/admin/anomalies',
    /** Handled app errors grouped by failure, P0 first, with triage. */
    APP_ERRORS: '/admin/errors',
    /** Old link: now redirects to Today's Liquidity filter. */
    LIQUIDITY_BOARD: '/admin/liquidity-board',

    
    // User Management
    USERS: '/admin/users',
    USER_DETAIL: (id: string | number) => `/admin/user/${id}` as const,
    BLOCKED_USERS: '/admin/blocked-users',
    VERIFICATIONS: '/admin/verifications',
    
    // Bounty Management
    BOUNTIES: '/admin/bounties',
    BOUNTY_DETAIL: (id: string | number) => `/admin/bounty/${id}` as const,
    /** Hunter applications for one bounty. */
    BOUNTY_REQUESTS: (id: string | number) => `/admin/bounty/${id}/requests` as const,
    /** Completion submissions (proof of work) for one bounty. */
    BOUNTY_COMPLETIONS: (id: string | number) => `/admin/bounty/${id}/completions` as const,
    /** Canonical event ledger for one bounty: the real lifecycle sequence. */
    BOUNTY_TIMELINE: (id: string | number) => `/admin/bounty/${id}/timeline` as const,
    
    // Financial & Transactions
    TRANSACTIONS: '/admin/transactions',
    WITHDRAWAL_RECOVERY: '/admin/withdrawal-recovery',
    BALANCE_RECONCILIATION: '/admin/balance-reconciliation',
    /** Releases held for a person to approve or reject. */
    RELEASE_REVIEWS: '/admin/release-reviews',
    
    // Analytics & Reporting
    ANALYTICS: '/admin/analytics',
    /** Old link: now redirects to the Trust & Safety queue's Reports tab. */
    REPORTS: '/admin/reports',

    // Trust & Safety: proactive bounty moderation queue (detect -> review ->
    // approve / hide / remove), separate from the user-report queue above.
    /** Old link: now redirects to the Trust & Safety queue's Listings tab. */
    MODERATION: '/admin/moderation',
    MODERATION_DETAIL: (id: string | number) => `/admin/moderation/${id}` as const,
    
    /**
     * One Trust & Safety queue (UX-07): listings, reports, disputes and ID
     * reviews as source tabs. Replaces the two screens both titled
     * "Moderation Queue".
     */
    TRUST_SAFETY: '/admin/trust-safety',
    TRUST_SAFETY_TAB: (tab: 'listings' | 'reports' | 'disputes' | 'id_reviews') =>
      `/admin/trust-safety?tab=${tab}` as const,

    // Dispute Management
    DISPUTES: '/admin/disputes',
    DISPUTE_DETAIL: (id: string | number) => `/admin/disputes/${id}` as const,
    /** Old link: now redirects to Today's Review filter. */
    REVIEW_QUEUE: '/admin/review-queue',
    /** Review Queue items with their actions: contacted, resolve, allow cash out (trust-spine T6/T22). */
    REVIEW_ACTIONS: '/admin/review-actions',
    
    // Settings section
    SETTINGS: {
      INDEX: '/admin/settings',
      GENERAL: '/admin/settings/general',
      // NOTIFICATIONS removed: /admin/settings/notifications persisted
      // nothing and no backend consumed any of its values -- there is no admin
      // alerting system for it to configure.
      SECURITY: '/admin/settings/security',
      // AUDIT_LOG removed: /admin/settings/audit-log rendered a hardcoded
      // seven-row mock array and shadowed the real, Supabase-backed audit
      // viewer. Settings now links to ADMIN.AUDIT_LOGS below.
    },
    
    // Support section
    SUPPORT: {
      INDEX: '/admin/support',
      HELP: '/admin/support/help',
      FEEDBACK: '/admin/support/feedback',
      /** Support cases, bug reports and ideas from people using Bounty (COM-03). */
      INBOX: '/admin/support/inbox',
    },
    
    // Error/fallback routes
    NOT_FOUND: '/admin/not-found',
    AUDIT_LOGS: '/admin/audit-logs',
  },
} as const;

export type RouteValue = string | ((...args: any[]) => string);
export type AppRoutes = typeof ROUTES;
