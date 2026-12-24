/** Publishing lands on the job's own workspace, stage A ("Your job is posted."). */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
  useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]),
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('app/screens/CreateBounty', () => {
  const { Text, TouchableOpacity } = require('react-native');
  const { useState } = require('react');
  return {
    CreateBountyFlow: (p: any) => {
      const [posted, setPosted] = useState(false);
      return (
        <>
          <Text>{posted ? 'confirmation' : 'step 1'}</Text>
          <TouchableOpacity testID="post" onPress={() => { setPosted(true); p.onKeepOnLeaveChange(true); }} />
          <TouchableOpacity testID="type" onPress={() => setPosted(true)} />
          <TouchableOpacity testID="finish" onPress={() => p.onComplete('b1')} />
          <TouchableOpacity testID="restart" onPress={() => p.onRestart()} />
        </>
      );
    },
  };
});

import { NeedHelpScreen } from '../../app/tabs/need-help-screen';

it('opens stage A after publishing, over a refreshed feed', () => {
  const setActiveScreen = jest.fn();
  const onBountyPosted = jest.fn();
  render(<NeedHelpScreen activeScreen="postings" setActiveScreen={setActiveScreen} onBountyPosted={onBountyPosted} />);
  fireEvent.press(screen.getByTestId('finish'));
  expect(setActiveScreen).toHaveBeenCalledWith('bounty');
  expect(onBountyPosted).toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b1', posted: '1' } });
});

it('puts My Jobs, on the new bounty, under its page when the shell can', () => {
  const setActiveScreen = jest.fn();
  const onShowInMyJobs = jest.fn();
  mockPush.mockClear();
  render(
    <NeedHelpScreen activeScreen="postings" entryKind="tab_visit" setActiveScreen={setActiveScreen} onShowInMyJobs={onShowInMyJobs} />
  );
  fireEvent.press(screen.getByTestId('finish'));
  expect(onShowInMyJobs).toHaveBeenCalledWith('b1');
  // Not the Home feed: that is where "back" used to leave a first-time poster.
  expect(setActiveScreen).not.toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledTimes(1);
});

describe('leaving the Post tab and coming back', () => {
  const tab = (isActive: boolean, entryKind: any = 'tab_visit') => (
    <NeedHelpScreen activeScreen="postings" setActiveScreen={jest.fn()} isActive={isActive} entryKind={entryKind} />
  );

  it('keeps a posted bounty\'s confirmation', () => {
    const view = render(tab(true));
    fireEvent.press(screen.getByTestId('post'));
    view.rerender(tab(false));
    view.rerender(tab(true));
    expect(screen.getByText('confirmation')).toBeTruthy();
  });

  it('still resets a flow that has not posted', () => {
    const view = render(tab(true));
    fireEvent.press(screen.getByTestId('type'));
    view.rerender(tab(false));
    expect(screen.getByText('step 1')).toBeTruthy();
  });

  it('starts fresh after View my bounty', () => {
    const view = render(tab(true));
    fireEvent.press(screen.getByTestId('post'));
    fireEvent.press(screen.getByTestId('finish'));
    view.rerender(tab(false));
    view.rerender(tab(true));
    expect(screen.getByText('step 1')).toBeTruthy();
  });

  it('opens the composer, not the old confirmation, for a "Post a bounty" button', () => {
    const view = render(tab(true));
    fireEvent.press(screen.getByTestId('post'));
    view.rerender(tab(false));
    view.rerender(tab(true, 'cta'));
    expect(screen.getByText('step 1')).toBeTruthy();
  });

  it('restarts on request', () => {
    render(tab(true));
    fireEvent.press(screen.getByTestId('post'));
    expect(screen.getByText('confirmation')).toBeTruthy();
    fireEvent.press(screen.getByTestId('restart'));
    expect(screen.getByText('step 1')).toBeTruthy();
  });
});
