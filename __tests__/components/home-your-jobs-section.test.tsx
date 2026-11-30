/**
 * Home's "Your jobs" section (components/home/your-jobs-section.tsx): what it
 * shows while loading, after a failed load, and for each row, at the type
 * standard (nothing under 14px, titles on up to 2 lines, the row is the target).
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));

import { YourJobsSection } from '../../components/home/your-jobs-section';
import { buildMyJobs } from '../../lib/my-jobs/build-my-jobs';
import { homeYourJobs } from '../../lib/my-jobs/home-your-jobs';
import { bounty, makeInput, NOW, request } from '../unit/my-jobs/fixtures';

/** jest.setup.js mocks react-native's StyleSheet, so flatten by hand. */
function flat(style: unknown): Record<string, unknown> {
  const list = ([] as unknown[]).concat(style as never).flat(Infinity as 1);
  return list.reduce<Record<string, unknown>>((acc, s) => (s && typeof s === 'object' ? { ...acc, ...(s as object) } : acc), {});
}

function rows() {
  const open = bounty({ id: 'open-1', title: 'Remove old furniture from my garage, the shed and the side passage' });
  const working = bounty({ id: 'working', status: 'in_progress', accepted_by: 'h1' });
  const offers = ['a', 'b', 'c'].map((h) => request({ bounty: open, hunter_id: h, id: `o-${h}` }));
  const model = buildMyJobs(makeInput({ postedBounties: [working, open], pendingApplicationsByBounty: new Map([['open-1', offers]]) }));
  return homeYourJobs(model.jobs, NOW);
}

const noop = () => {};

it('while loading, says so and lists no row', () => {
  render(<YourJobsSection state="loading" rows={rows()} onOpenJob={noop} onSeeAll={noop} onRetry={noop} />);
  expect(screen.getByText('Loading your jobs…')).toBeTruthy();
  expect(screen.queryByTestId('your-job-row-open-1')).toBeNull();
});

it('after a failed first load, offers to try again rather than saying there are no jobs', () => {
  const onRetry = jest.fn();
  render(<YourJobsSection state="error" rows={[]} onOpenJob={noop} onSeeAll={noop} onRetry={onRetry} />);
  fireEvent.press(screen.getByTestId('your-jobs-retry'));
  expect(onRetry).toHaveBeenCalled();
});

it('one row per job: the title on up to 2 lines, the step line, the next step; a tap opens the job', () => {
  const onOpenJob = jest.fn();
  render(<YourJobsSection state="ready" rows={rows()} onOpenJob={onOpenJob} onSeeAll={noop} onRetry={noop} />);
  const row = screen.getByTestId('your-job-row-open-1');
  expect(screen.getAllByTestId('your-job-row-title')[0].props.numberOfLines).toBe(2);
  expect(screen.getAllByTestId('your-job-row-step')[0].props.children).toBe('Step 2 of 5 · Choosing help');
  expect(screen.getAllByTestId('your-job-row-next')[0].props.children).toBe('Next: See each person');
  fireEvent.press(row);
  expect(onOpenJob).toHaveBeenCalledWith(expect.objectContaining({ bountyId: 'open-1' }));
  expect(flat(row.props.style).minHeight).toBeGreaterThanOrEqual(48);
});

it('no text under 14px, with sides labelled', () => {
  const view = render(
    <YourJobsSection state="ready" rows={rows()} showSides stale onOpenJob={noop} onSeeAll={noop} onRetry={noop} />
  );
  const texts = view.UNSAFE_root.findAll((n) => n.type === 'Text');
  expect(texts.length).toBeGreaterThan(5);
  for (const t of texts) {
    const size = flat(t.props.style).fontSize as number | undefined;
    if (size !== undefined) expect([t.props.children, size >= 14]).toEqual([t.props.children, true]);
  }
});
