/**
 * Whether a bounty's detail sheet is open. The sheet belongs to the card that
 * opened it, so a board that moved or dropped that card would close the sheet
 * and lose the offer being typed in it. While one is open, boards keep their
 * cards where they are.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';

let openCount = 0;
const listeners = new Set<() => void>();
const change = (by: 1 | -1) => {
  openCount += by;
  listeners.forEach(listener => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const isOpen = () => openCount > 0;

/** Called by the sheet. */
export function useMarkBountyDetailOpen() {
  useEffect(() => {
    change(1);
    return () => change(-1);
  }, []);
}

/**
 * `value` as it was when a detail sheet opened, until it closes. `refresh`
 * brings the kept value's contents up to date without changing its order.
 */
export function useHeldWhileDetailOpen<T>(value: T, refresh: (kept: T) => T): T {
  const open = useSyncExternalStore(subscribe, isOpen, isOpen);
  const kept = useRef(value);
  useEffect(() => {
    if (!open) kept.current = value;
  }, [open, value]);
  return open ? refresh(kept.current) : value;
}
