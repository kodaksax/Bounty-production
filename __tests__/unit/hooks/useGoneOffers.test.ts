/** #1171: the poster hears about an offer that left the list on its own. */
import { act, renderHook } from '@testing-library/react-native';
import { describeGoneOffers, useGoneOffers } from '../../../hooks/useGoneOffers';
import { useShownPerson } from '../../../hooks/useShownPerson';

const ana = { id: 'r1', profile: { username: 'Ana' } };
const ben = { id: 'r2', profile: { username: 'Ben' } };
const cy = { id: 'r3', profile: { username: null } };

const setup = (initial: (typeof ana | typeof cy)[]) =>
  renderHook(({ list, live }: { list: any[]; live: boolean }) => useGoneOffers(list, live), {
    initialProps: { list: initial, live: true },
  });

test('the words', () => {
  expect(describeGoneOffers([])).toBeNull();
  expect(describeGoneOffers([ana])).toBe("Ana's offer is no longer available.");
  expect(describeGoneOffers([cy])).toBe('An offer is no longer available.');
  expect(describeGoneOffers([ana, ben])).toBe('2 offers are no longer available.');
});

test('names an offer that left, and not one that arrived', () => {
  const h = setup([ana]);
  h.rerender({ list: [ana, ben], live: true });
  expect(h.result.current.note).toBeNull();
  h.rerender({ list: [ben], live: true });
  expect(h.result.current.note).toBe("Ana's offer is no longer available.");
  act(() => h.result.current.clear());
  expect(h.result.current.note).toBeNull();
});

test("says nothing about an offer the poster passed on, or while they are choosing", () => {
  const h = setup([ana, ben]);
  act(() => h.result.current.markPassed('r1'));
  h.rerender({ list: [ben], live: true });
  expect(h.result.current.note).toBeNull();
  act(() => h.result.current.setChoosing(true));
  h.rerender({ list: [], live: true });
  expect(h.result.current.note).toBeNull();
});

test('says nothing once the job has closed', () => {
  const h = setup([ana, ben]);
  h.rerender({ list: [], live: false });
  expect(h.result.current.note).toBeNull();
});

test('passing on someone still moves to the next person', () => {
  const h = renderHook(({ list }: { list: any[] }) => useShownPerson(list, id => id !== 'r1'), {
    initialProps: { list: [ana, ben] as any[] },
  });
  act(() => h.result.current[1](0));
  h.rerender({ list: [ben] });
  expect(h.result.current[0]).toBe(0);
  h.rerender({ list: [cy] });
  expect(h.result.current[0]).toBeNull();
});
