import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * Unsent composer text, kept per (signed-in user, conversation) for the life
 * of the app process. Leaving a chat mid-message and coming back restores what
 * was typed; sending (which clears the composer) clears the draft.
 *
 * Drafts are in memory only: nothing is written to disk, and keying by user id
 * means a different account signing in on this device never sees them.
 */
const drafts = new Map<string, string>();

function draftKey(userId: string | null | undefined, conversationId: string | null | undefined) {
  if (!userId || !conversationId) return null;
  return `${userId}:${conversationId}`;
}

/** Test/sign-out helper: forget every draft. */
export function clearAllMessageDrafts() {
  drafts.clear();
}

/**
 * Drop-in replacement for `useState('')` on a chat composer.
 */
export function useMessageDraft(
  userId: string | null | undefined,
  conversationId: string | null | undefined
): [string, Dispatch<SetStateAction<string>>] {
  const key = draftKey(userId, conversationId);
  // The text is stored with the key it belongs to, so a change of key (the
  // user id resolving after first render, or the screen being reused for
  // another conversation) can never save one chat's text under another.
  const [state, setState] = useState(() => ({ key, text: key ? drafts.get(key) ?? '' : '' }));
  const text = state.key === key ? state.text : key ? drafts.get(key) ?? '' : '';

  useEffect(() => {
    if (state.key !== key) setState({ key, text: key ? drafts.get(key) ?? '' : '' });
  }, [key, state.key]);

  // Save on every change so the draft is current whenever the screen unmounts.
  useEffect(() => {
    if (!state.key) return;
    if (state.text.length > 0) drafts.set(state.key, state.text);
    else drafts.delete(state.key);
  }, [state]);

  // Stable for the life of the screen (like a useState setter), so callbacks
  // with empty dependency lists still write to the current conversation.
  const keyRef = useRef(key);
  keyRef.current = key;
  const setDraft = useCallback<Dispatch<SetStateAction<string>>>(
    value =>
      setState(prev => {
        const k = keyRef.current;
        const current = prev.key === k ? prev.text : k ? drafts.get(k) ?? '' : '';
        return { key: k, text: typeof value === 'function' ? value(current) : value };
      }),
    []
  );
  return [text, setDraft];
}
