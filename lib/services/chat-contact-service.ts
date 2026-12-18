import { supabase } from '../supabase';

/**
 * Whether the signed-in user may send phone numbers or email addresses in
 * this chat (rpc_chat_contact_allowed, migration 20261218130000).
 *
 * 'unknown' when the server can't say (offline, or the migration isn't
 * applied yet): the composer then falls back to the advisory warning and the
 * server still has the final word.
 */
export async function chatContactAllowed(conversationId: string): Promise<boolean | 'unknown'> {
  try {
    const { data, error } = await supabase.rpc('rpc_chat_contact_allowed', {
      p_conversation_id: conversationId,
    });
    if (error || typeof data !== 'boolean') return 'unknown';
    return data;
  } catch {
    return 'unknown';
  }
}
