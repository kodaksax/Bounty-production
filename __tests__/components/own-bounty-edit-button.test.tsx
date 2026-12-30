/**
 * The poster's Edit on their own bounty outside the job page (feed cards and
 * the like). It shows only to the poster and opens the job page with its
 * editor, which decides what may change (full editor, "Add details", or why
 * it's locked).
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
const mockAuth: { session: { user: { id: string } } | null } = { session: { user: { id: 'poster-1' } } };
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => mockAuth }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
const mockTrack = jest.fn();
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) },
}));

// eslint-disable-next-line import/first
import { OwnBountyEditButton, editBountyHref, isOwnBounty } from '../../components/own-bounty-edit-button';

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.session = { user: { id: 'poster-1' } };
});

describe('OwnBountyEditButton', () => {
  it('shows to the poster and opens the job page with its editor', () => {
    const stopPropagation = jest.fn();
    render(<OwnBountyEditButton bountyId={42} posterId="poster-1" source="feed_card" title="Mow the lawn" />);
    fireEvent.press(screen.getByLabelText('Edit your bounty: Mow the lawn'), { stopPropagation });
    expect(stopPropagation).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/postings/[bountyId]',
      params: { bountyId: '42', openEdit: 'true' },
    });
    expect(mockTrack).toHaveBeenCalledWith('bounty_edit_entry_tapped', { bounty_id: '42', source: 'feed_card' });
  });

  it('shows nothing to anyone else', () => {
    render(<OwnBountyEditButton bountyId={42} posterId="someone-else" source="feed_card" />);
    expect(screen.queryByTestId('own-bounty-edit')).toBeNull();
  });

  it('shows nothing when signed out', () => {
    mockAuth.session = null;
    render(<OwnBountyEditButton bountyId={42} posterId="poster-1" source="feed_grid" variant="onImage" />);
    expect(screen.queryByTestId('own-bounty-edit')).toBeNull();
  });

  it('still opens the editor if analytics throws', () => {
    mockTrack.mockImplementation(() => {
      throw new Error('offline');
    });
    render(<OwnBountyEditButton bountyId="b1" posterId="poster-1" source="feed_compact" variant="chip" />);
    fireEvent.press(screen.getByTestId('own-bounty-edit'));
    expect(mockPush).toHaveBeenCalledTimes(1);
  });
});

describe('helpers', () => {
  it('isOwnBounty compares ids as strings and needs both', () => {
    expect(isOwnBounty(7, '7')).toBe(true);
    expect(isOwnBounty('a', 'b')).toBe(false);
    expect(isOwnBounty(null, 'a')).toBe(false);
    expect(isOwnBounty('a', null)).toBe(false);
  });

  it('editBountyHref is the same link My Jobs uses', () => {
    expect(editBountyHref('x')).toEqual({ pathname: '/postings/[bountyId]', params: { bountyId: 'x', openEdit: 'true' } });
  });
});
