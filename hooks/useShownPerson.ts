import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Which applicant is open on the poster's job page, by position in the list.
 *
 * The list is live and sorted nearest first, so someone applying can land
 * above the person being read. The position then moves with that person:
 * "Choose" must never end up under someone else's profile.
 *
 * `closeWhenGone(id)`: the person being read left the list. True closes the
 * view instead of putting the next person in their place unannounced (#1171).
 */
export function useShownPerson(
  applicants: readonly { id?: string | number | null }[],
  closeWhenGone?: (id: string) => boolean
) {
  const [personIndex, setPersonIndex] = useState<number | null>(null);
  const shownId = useRef<string | null>(null);
  const idAt = (index: number | null) =>
    index === null || applicants[index]?.id == null ? null : String(applicants[index].id);

  // The list changed. Declared before the effect below, which would otherwise
  // overwrite `shownId` with whoever is at the old position now.
  useLayoutEffect(() => {
    if (personIndex === null) return;
    const at = applicants.findIndex(r => String(r.id) === shownId.current);
    if (at < 0 && shownId.current !== null && closeWhenGone?.(shownId.current)) setPersonIndex(null);
    else if (at < 0) shownId.current = idAt(personIndex);
    else if (at !== personIndex) setPersonIndex(at);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the list changes
  }, [applicants]);

  // The poster moved to someone else.
  useLayoutEffect(() => {
    shownId.current = idAt(personIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the position changes
  }, [personIndex]);

  return [personIndex, setPersonIndex] as const;
}
