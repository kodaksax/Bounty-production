/**
 * The last message a PERSON sent in each conversation, for My Jobs' quote
 * ("Ana sent you a message: “I can come Saturday”").
 *
 * get_conversation_summaries' last_message_text is the last message of any
 * kind, including the event cards the server writes in someone's name
 * ("Applied to this bounty.", message_type 'system'), which My Jobs then
 * quoted as the helper's own words (Whole-Job Test E2E-12). This reads the
 * messages themselves with the job pages' rule (isPersonMessage: a text,
 * photo or file, never a system card or the app's hire welcome).
 *
 * Reads only, one small query per conversation asked about; My Jobs asks
 * only for the conversations it quotes (the ones with unread messages).
 */
import { PERSON_MESSAGE_TYPES, isPersonMessage } from '../utils/hired-phase';
import { mediaPreviewLabel } from '../utils/message-media';
import { supabase } from '../supabase';

/** How far back to look past hire welcomes for a person's message. */
const LOOKBACK = 5;

/**
 * Conversation id → the text of the last message a person sent (a media
 * label for a photo or file), or null when nobody has written yet. A
 * conversation whose read failed is left out, so the caller shows no quote.
 */
export async function fetchLastPersonMessages(conversationIds: readonly string[]): Promise<Map<string, string | null>> {
  const unique = Array.from(new Set(conversationIds.filter(Boolean).map(String)));
  const out = new Map<string, string | null>();
  await Promise.all(
    unique.map(async (id) => {
      const { data, error } = await supabase
        .from('messages')
        .select('text, media_url, message_type, created_at')
        .eq('conversation_id', id)
        .in('message_type', PERSON_MESSAGE_TYPES as unknown as string[])
        .order('created_at', { ascending: false })
        .limit(LOOKBACK);
      if (error) return;
      const rows = (data ?? []) as { text: string | null; media_url: string | null; message_type: string | null }[];
      const last = rows.find((m) => isPersonMessage({ text: m.text, messageType: m.message_type }));
      out.set(id, last ? last.text?.trim() || (last.media_url ? mediaPreviewLabel(last.media_url) : null) : null);
    })
  );
  return out;
}
