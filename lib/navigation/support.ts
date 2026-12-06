/**
 * Where "Contact support" goes, from anywhere in the app.
 *
 * /support/contact starts a conversation with the Bounty team in the support
 * chat (PostHog Support), with the job attached when there is one, and falls
 * back to the email form when the chat is unavailable. /support lists the
 * person's conversations. Both keep the person's place: they are pushed on top
 * of the current screen, and Back returns to it.
 */
import type { SupportEntryPoint } from '../services/support-service';

export interface SupportRouteParams {
  entry: SupportEntryPoint;
  bountyId?: string | null;
  bountyTitle?: string | null;
}

/** The expo-router push argument for a new support conversation. */
export function supportContactHref({ entry, bountyId, bountyTitle }: SupportRouteParams) {
  const params: Record<string, string> = { entry };
  if (bountyId) params.bountyId = bountyId;
  if (bountyId && bountyTitle) params.bountyTitle = bountyTitle;
  return { pathname: '/support/contact', params } as const;
}

/** The expo-router push argument for the person's support conversations. */
export function supportInboxHref(entry: SupportEntryPoint = 'help_center') {
  return { pathname: '/support', params: { entry } } as const;
}
