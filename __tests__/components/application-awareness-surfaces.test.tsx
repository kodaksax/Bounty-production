/** Where a new application stays visible after its banner: the tab, the card, the person. */
import { act, render, renderHook, screen } from '@testing-library/react-native';
import React from 'react';

jest.mock('lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('expo-blur', () => ({ BlurView: () => null }));
jest.mock('react-native-gesture-handler', () => ({ Gesture: {}, GestureDetector: ({ children }: any) => children }));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  Easing: { out: (e: unknown) => e, cubic: (v: number) => v },
}));
jest.mock('../../components/ui/tab-pager', () => ({ useTabPager: () => null }));
jest.mock('../../lib/storage', () => ({ storage: { getItem: jest.fn(), setItem: jest.fn() } }));
jest.mock('../../lib/applications/application-alerts-context', () => ({
  useApplicationAlerts: () => ({ applicantsByBounty: new Map(), newByBounty: new Map() }),
}));

import { MyBountyProgressBanner } from '../../components/my-bounty-progress-banner';
import { newApplicantsLine } from '../../components/my-jobs/other-jobs-bar';
import { FloatingTabBar } from '../../components/ui/floating-tab-bar';
import { useShownPerson } from '../../hooks/useShownPerson';

describe('the My jobs badge', () => {
  const bar = (props: object) => render(<FloatingTabBar activeScreen="bounty" onNavigate={jest.fn()} {...props} />);

  it('counts new applicants with unread messages, and says which is which', () => {
    bar({ newApplicantCount: 2, unreadMessageCount: 3 });
    expect(screen.getByText('5')).toBeTruthy();
    expect(screen.getByLabelText('My jobs, 2 new applicants, 3 unread messages')).toBeTruthy();
  });

  it('shows for an applicant alone, and not for nobody', () => {
    bar({ newApplicantCount: 1 });
    expect(screen.getByLabelText('My jobs, 1 new applicant')).toBeTruthy();
    screen.unmount();
    bar({});
    expect(screen.queryByTestId('my-jobs-badge')).toBeNull();
  });
});

describe("the poster's card on Home", () => {
  const card = (props: object) => (
    <MyBountyProgressBanner
      bounty={{ id: 'b', title: 'Move a couch', amount: 40, is_for_honor: false }}
      stage="open"
      onPress={jest.fn()}
      {...props}
    />
  );

  it('says people want to help instead of "Waiting for a hunter"', () => {
    const view = render(card({}));
    expect(screen.getByText('Waiting for a hunter')).toBeTruthy();
    view.rerender(card({ applicants: 1, newApplicants: 1 }));
    expect(screen.getByText('1 person wants to help')).toBeTruthy();
    expect(screen.getByText('1 new')).toBeTruthy();
    expect(screen.getByTestId('live-accent', { includeHiddenElements: true })).toBeTruthy();
    view.rerender(card({ applicants: 3, newApplicants: 0 }));
    expect(screen.getByText('3 people want to help')).toBeTruthy();
    expect(screen.queryByTestId('progress-new-applicants')).toBeNull();
  });

  it('does not flash for people who were there when it was drawn', () => {
    render(card({ applicants: 2, newApplicants: 2 }));
    expect(screen.queryByTestId('live-accent', { includeHiddenElements: true })).toBeNull();
  });

  it('leaves the later stages alone', () => {
    render(card({ stage: 'in_progress', applicants: 2, newApplicants: 2 }));
    expect(screen.getByText('A hunter is on it')).toBeTruthy();
    expect(screen.queryByTestId('progress-new-applicants')).toBeNull();
  });
});

// Shoal, 2026-12-15: the badge said 1, My Jobs showed a more urgent job and
// "5 need you", and the agent never found who had applied.
describe('My Jobs, when another job has the page', () => {
  const job = (bountyId: string, side = 'posted') => ({ bountyId, side, title: `Job ${bountyId}` }) as any;
  const others = [job('a'), job('b'), job('mine', 'doing')];

  it('says which job the new people are on', () => {
    expect(newApplicantsLine(others, new Map([['a', 1]]))).toBe('1 new applicant on “Job a”');
    expect(newApplicantsLine(others, new Map([['a', 1], ['b', 2]]))).toBe('3 new applicants on 2 jobs');
  });

  it('says nothing for nobody, or for a job that is already showing', () => {
    expect(newApplicantsLine(others, new Map())).toBeNull();
    expect(newApplicantsLine(others, new Map([['showing', 2]]))).toBeNull();
  });
});

describe('the person open on the job page', () => {
  const list = (...ids: string[]) => ids.map(id => ({ id }));
  const start = (ids: string[]) =>
    renderHook(({ people }: { people: { id: string }[] }) => useShownPerson(people), {
      initialProps: { people: list(...ids) },
    });

  it('stays the same person when someone nearer applies', () => {
    const { result, rerender } = start(['jordan', 'sam']);
    act(() => result.current[1](0));
    rerender({ people: list('nearer', 'jordan', 'sam') });
    expect(result.current[0]).toBe(1);
    rerender({ people: list('jordan', 'sam') });
    expect(result.current[0]).toBe(0);
  });

  it('shows whoever took the place of someone who left, and follows them after', () => {
    const { result, rerender } = start(['jordan', 'sam', 'ann']);
    act(() => result.current[1](0));
    rerender({ people: list('sam', 'ann') });
    expect(result.current[0]).toBe(0);
    rerender({ people: list('nearer', 'sam', 'ann') });
    expect(result.current[0]).toBe(1);
  });

  it('opens nobody by itself', () => {
    const { result, rerender } = start([]);
    rerender({ people: list('jordan') });
    expect(result.current[0]).toBeNull();
  });
});
