/**
 * app/support/[ticketId] — one conversation with the Bounty team. Opened from
 * the support list and from a "Bounty support replied" notification
 * (notification-deep-links: support_reply -> /support/<ticketId>).
 *
 * Only the server decides whether this person may read the ticket: it asks
 * PostHog as the signed-in account (or this device's guest session), and
 * PostHog refuses a ticket that is not theirs.
 */
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback } from 'react';
import { SupportThread } from '../../components/support/support-thread';
import { supportInboxHref } from '../../lib/navigation/support';
import { toEntryPoint } from '../../lib/services/support-service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function SupportConversationRoute() {
  const params = useLocalSearchParams<{ ticketId?: string; entry?: string }>();
  const router = useRouter();
  const raw = Array.isArray(params.ticketId) ? params.ticketId[0] : params.ticketId;
  const ticketId = raw && UUID.test(raw) ? raw : null;
  const entry = toEntryPoint(Array.isArray(params.entry) ? params.entry[0] : params.entry ?? 'notification');

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(supportInboxHref(entry) as never);
  }, [router, entry]);

  // A malformed link: the list, rather than an empty "new conversation".
  if (!ticketId) return <Redirect href={supportInboxHref(entry) as never} />;

  return <SupportThread key={ticketId} ticketId={ticketId} entryPoint={entry} onBack={goBack} />;
}
