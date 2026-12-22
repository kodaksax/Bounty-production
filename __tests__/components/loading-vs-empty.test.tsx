/**
 * Loading, empty and failed must never look the same. Each of these screens
 * used to show "nothing here" for a read that failed.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockGetAll = jest.fn();
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getAll: (...a: unknown[]) => mockGetAll(...a) } }));
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getAll: (...a: unknown[]) => mockGetAll(...a) } }));
jest.mock('lib/services/userProfile', () => ({ userProfileService: { getProfile: jest.fn(() => new Promise(() => {})) } }));
jest.mock('lib/utils/data-utils', () => ({ getCurrentUserId: () => 'me' }));
jest.mock('lib/wallet-context', () => ({ useWallet: () => ({}) }));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }));

// eslint-disable-next-line import/first
import { HistoryScreen } from '../../components/history-screen';

// The global react-native mock renders FlatList as an empty host element, so
// the list's rows and its empty slot would never appear.
beforeAll(() => {
  const RN = jest.requireMock('react-native');
  RN.FlatList = ({ data = [], renderItem, ListEmptyComponent }: any) =>
    data.length > 0 ? (
      <>{data.map((item: any) => <React.Fragment key={item.id}>{renderItem({ item })}</React.Fragment>)}</>
    ) : (
      ListEmptyComponent ?? null
    );
});

const job = {
  id: 'b1',
  title: 'Move a couch',
  description: 'Two flights of stairs',
  amount: 60,
  status: 'completed',
  created_at: '2026-12-01T00:00:00Z',
  poster_id: 'me',
  accepted_by: 'helper',
};

describe('History: loading, failed and empty are three different screens', () => {
  beforeEach(() => {
    mockGetAll.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('a failed read offers a retry, never "No History Yet"', async () => {
    mockGetAll.mockRejectedValue(new Error('Network request failed'));
    const { getByText, queryByText } = render(<HistoryScreen onBack={() => {}} />);
    await waitFor(() => expect(getByText("We couldn't load your history")).toBeTruthy());
    expect(queryByText('No History Yet')).toBeNull();

    mockGetAll.mockResolvedValue([]);
    fireEvent.press(getByText('Try again'));
    await waitFor(() => expect(getByText('No History Yet')).toBeTruthy());
  });

  it('shows the jobs without waiting for the other person’s name', async () => {
    mockGetAll.mockImplementation(({ status }: { status: string }) =>
      Promise.resolve(status === 'completed' ? [job] : [])
    );
    const { getByText, queryByLabelText } = render(<HistoryScreen onBack={() => {}} />);
    await waitFor(() => expect(getByText('Move a couch')).toBeTruthy());
    expect(queryByLabelText('Loading your history')).toBeNull();
  });
});
