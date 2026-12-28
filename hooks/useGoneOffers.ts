import { useCallback, useEffect, useRef, useState } from 'react';
import { firstName } from '../lib/my-jobs/format';

export interface OfferRow {
  id?: string | number | null;
  profile?: { username?: string | null } | null;
}

/**
 * A withdrawn offer is deleted, so all this page can see is that it left the
 * list. It may also have expired, or its account closed: the words fit all three.
 */
export function describeGoneOffers(gone: readonly OfferRow[]): string | null {
  if (gone.length === 0) return null;
  if (gone.length > 1) return `${gone.length} offers are no longer available.`;
  const name = firstName(gone[0].profile?.username);
  return name ? `${name}'s offer is no longer available.` : 'An offer is no longer available.';
}

/**
 * Tells the poster when an offer leaves the live list without them doing it
 * (#1171). Before, the count dropped with no word about who or why.
 *
 * `live`: the job is open with nobody chosen. When it closes, every offer
 * leaves the list at once, and that is not news about any one of them.
 */
export function useGoneOffers(applicants: readonly OfferRow[], live: boolean) {
  const [note, setNote] = useState<string | null>(null);
  const before = useRef<readonly OfferRow[]>([]);
  const passed = useRef(new Set<string>());
  const choosing = useRef(false);

  useEffect(() => {
    const was = before.current;
    before.current = applicants;
    if (!live || choosing.current) return;
    const now = new Set(applicants.map(r => String(r.id)));
    const gone = was.filter(
      r => r.id != null && !now.has(String(r.id)) && !passed.current.has(String(r.id))
    );
    if (gone.length > 0) setNote(describeGoneOffers(gone));
  }, [applicants, live]);

  /** The poster said "Not this time" to this offer. */
  const markPassed = useCallback((id: string | number) => {
    passed.current.add(String(id));
  }, []);
  /** False for an offer the poster passed on: the view then moves to the next person. */
  const leftOnItsOwn = useCallback((id: string) => !passed.current.has(id), []);
  /** While the poster is choosing: a hire closes the other offers, and a failed one shows its own message. */
  const setChoosing = useCallback((value: boolean) => {
    choosing.current = value;
  }, []);
  const clear = useCallback(() => setNote(null), []);

  return { note, clear, markPassed, leftOnItsOwn, setChoosing };
}
