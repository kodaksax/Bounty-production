// Shared helper for logging to `share_link_events` (see
// supabase/migrations/20260723_add_share_link_events.sql). Used by
// share-bounty/share-profile both for the initial page view and for the
// app_redirect/store_redirect beacons fired by the client-side redirect
// script in _shared/og-html.ts.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

export type ShareEventType = 'page_view' | 'app_redirect' | 'store_redirect';

/**
 * The tags the app puts on the links it shares (lib/utils/share-utils.ts), as
 * share_link_events columns. An untagged visit adds none.
 */
export function shareTags(url: string): Record<string, string> {
  const query = new URL(url).searchParams;
  const tags: Record<string, string> = {};
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const value = query.get(key);
    if (value && /^[\w.-]{1,64}$/.test(value)) tags[key] = value;
  }
  return tags;
}

export async function logShareEvent(
  supabaseAdmin: SupabaseClient,
  params: {
    contentType: 'bounty' | 'profile';
    contentId: string;
    eventType: ShareEventType;
    req: Request;
  }
): Promise<void> {
  const { contentType, contentId, eventType, req } = params;
  try {
    const { error } = await supabaseAdmin.from('share_link_events').insert({
      content_type: contentType,
      content_id: contentId,
      event_type: eventType,
      user_agent: req.headers.get('user-agent'),
      referrer: req.headers.get('referer'),
      ...shareTags(req.url),
    });
    if (error) console.error('[share-log] failed to log share event', error.message);
  } catch (err) {
    // Analytics logging must never break the share page itself.
    console.error('[share-log] failed to log share event', err);
  }
}
