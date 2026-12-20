import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { ProofItem } from '../lib/services/completion-types';
import { clearWorkDraft, readWorkDraft, saveWorkDraft } from '../lib/storage/work-draft';

/** Work the poster sent back, to start the next version from. */
export interface SentBackWork {
  message: string;
  proofItems: ProofItem[];
  /** When that version was sent (ISO). */
  sentAt?: string | null;
}

interface Work {
  message: string;
  proofItems: ProofItem[];
}

const EMPTY: Work = { message: '', proofItems: [] };

/**
 * Work sent from the chat used to keep a photo's shared address as `remoteUri`,
 * and installed versions still do. Without this the draft, which keeps photos by
 * `url`, would show none of them and save none of them.
 */
const withSharedAddress = (item: ProofItem & { remoteUri?: string }): ProofItem =>
  item.url || !item.remoteUri ? item : { ...item, url: item.remoteUri };
const SAVE_AFTER_MS = 400;

/**
 * The note and photos a helper is putting together for a job, kept on the
 * device until they are sent (lib/storage/work-draft.ts). Used by the job page
 * and the chat's sheet, which had a copy each and kept neither.
 *
 * Starts from the saved draft, or from work the poster sent back, whichever is
 * newer: a draft older than the version already sent was finished elsewhere.
 * Anything typed while that loads is kept.
 */
export function useWorkDraft({
  bountyId,
  hunterId,
  active = true,
  loadSentBack,
}: {
  bountyId: string | null | undefined;
  hunterId: string | null | undefined;
  /** False while the form is out of sight (a closed sheet): nothing loads. */
  active?: boolean;
  loadSentBack?: () => Promise<SentBackWork | null> | SentBackWork | null;
}) {
  const [work, setWork] = useState<Work>(EMPTY);
  const [restored, setRestored] = useState(false);

  // Read and written synchronously, so two changes in one tap both survive and
  // a save on the way out writes what was last typed.
  const workRef = useRef<Work>(EMPTY);
  const edited = useRef({ message: false, proofItems: false });
  const unsaved = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const owner = useRef<{ hunterId: string; bountyId: string } | null>(null);
  const loadedKey = useRef<string | null>(null);
  const sent = useRef(false);
  const loadSentBackRef = useRef(loadSentBack);
  loadSentBackRef.current = loadSentBack;

  const show = useCallback((next: Work) => {
    workRef.current = next;
    setWork(next);
  }, []);

  const save = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!unsaved.current || !owner.current) return;
    unsaved.current = false;
    void saveWorkDraft(owner.current.hunterId, owner.current.bountyId, workRef.current);
  }, []);

  const change = useCallback(
    (part: Partial<Work>) => {
      if (part.message !== undefined) edited.current.message = true;
      if (part.proofItems !== undefined) edited.current.proofItems = true;
      unsaved.current = true;
      show({ ...workRef.current, ...part });
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(save, SAVE_AFTER_MS);
    },
    [save, show]
  );

  const setMessage = useCallback((message: string) => change({ message }), [change]);
  const setProofItems = useCallback(
    (update: (current: ProofItem[]) => ProofItem[]) => change({ proofItems: update(workRef.current.proofItems) }),
    [change]
  );

  useEffect(() => {
    if (!active || !bountyId || !hunterId) return;
    const key = `${hunterId}:${bountyId}`;
    if (loadedKey.current === key) return;
    const { current: shownFor } = owner;
    if (sent.current || (shownFor && `${shownFor.hunterId}:${shownFor.bountyId}` !== key)) {
      save();
      sent.current = false;
      edited.current = { message: false, proofItems: false };
      show(EMPTY);
      setRestored(false);
    }
    owner.current = { hunterId, bountyId };
    loadedKey.current = key;

    let done = false;
    let stale = false;
    void (async () => {
      const [draft, sentBack] = await Promise.all([
        readWorkDraft(hunterId, bountyId),
        Promise.resolve()
          .then(() => loadSentBackRef.current?.() ?? null)
          .catch(() => null),
      ]);
      if (stale) return;
      done = true;
      const sentAt = sentBack?.sentAt ? Date.parse(sentBack.sentAt) : NaN;
      const kept = draft && !(draft.savedAt <= sentAt) ? draft : null;
      const start = kept ?? sentBack;
      if (!start) return;
      show({
        message: edited.current.message ? workRef.current.message : start.message,
        proofItems: edited.current.proofItems ? workRef.current.proofItems : start.proofItems.map(withSharedAddress),
      });
      setRestored(!!kept);
    })();
    return () => {
      if (done) return;
      // Closed before it loaded: load again next time.
      stale = true;
      loadedKey.current = null;
    };
  }, [active, bountyId, hunterId, save, show]);

  // The phone may close the app at any moment once it is in the background.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') save();
    });
    return () => {
      subscription.remove();
      save();
    };
  }, [save]);

  /** The work was sent: nothing is kept, and the next time starts over. */
  const clear = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    unsaved.current = false;
    loadedKey.current = null;
    sent.current = true;
    if (owner.current) await clearWorkDraft(owner.current.hunterId, owner.current.bountyId);
  }, []);

  return { message: work.message, proofItems: work.proofItems, setMessage, setProofItems, restored, clear };
}
