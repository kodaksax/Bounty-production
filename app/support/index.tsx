/**
 * app/support — the person's conversations with the Bounty team (PostHog
 * Support). Reached from Settings › Help & Support and Feedback & Support.
 * See components/support/support-inbox.
 */
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useState } from 'react';
import { SupportFallback } from '../../components/support/support-fallback';
import { SupportInbox } from '../../components/support/support-inbox';
import { supportContactHref } from '../../lib/navigation/support';
import { ROUTES } from '../../lib/routes';
import { toEntryPoint } from '../../lib/services/support-service';

export default function SupportInboxRoute() {
  const params = useLocalSearchParams<{ entry?: string }>();
  const router = useRouter();
  const entry = toEntryPoint(Array.isArray(params.entry) ? params.entry[0] : params.entry ?? 'help_center');
  const [refreshKey, setRefreshKey] = useState(0);
  const firstFocus = React.useRef(true);

  // Coming back from a conversation: refresh the unread dots.
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      setRefreshKey((k) => k + 1);
    }, [])
  );

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(ROUTES.TABS.BOUNTY_APP as never);
  }, [router]);

  return (
    <SupportInbox
      entryPoint={entry}
      refreshKey={refreshKey}
      onBack={goBack}
      onOpenTicket={(ticketId) => router.push({ pathname: '/support/[ticketId]', params: { ticketId, entry } } as never)}
      onNewConversation={() => router.push(supportContactHref({ entry }) as never)}
      fallback={<SupportFallback onBack={goBack} />}
    />
  );
}
