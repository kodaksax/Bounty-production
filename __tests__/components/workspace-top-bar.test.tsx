/**
 * The job screens' back + Help row (WorkspaceTopBar) is pinned above the
 * scroll view through WorkspaceLayout's `topBar`, so it never scrolls away.
 * WorkspaceHeader draws the same row itself unless told it is pinned
 * (`hideTopBar`), so a screen never shows two back buttons.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { ScrollView, Text } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { ScrollView: RNScrollView, View } = require('react-native');
  return {
    KeyboardAvoidingScreen: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    KeyboardAwareScrollView: (props: any) => <RNScrollView {...props} />,
  };
});

import { WorkspaceHeader, WorkspaceLayout, WorkspaceTopBar } from '../../components/poster';

const header = {
  icon: 'work' as const,
  title: 'Mount a TV',
  step: 2,
  stage: 'Step 2 of 5 · Choosing someone',
};

describe('WorkspaceTopBar', () => {
  it('has the back button with its label and a Help button', () => {
    const onBack = jest.fn();
    const onHelp = jest.fn();
    render(<WorkspaceTopBar onBack={onBack} backLabel="Your job" onHelp={onHelp} />);
    fireEvent.press(screen.getByLabelText('Back to Your job'));
    fireEvent.press(screen.getByLabelText('Help with this job'));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onHelp).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Your job')).toBeTruthy();
  });

  it('defaults to "My Jobs" and leaves Help out when there is no handler', () => {
    render(<WorkspaceTopBar onBack={jest.fn()} />);
    expect(screen.getByLabelText('Back to My Jobs')).toBeTruthy();
    expect(screen.queryByLabelText('Help with this job')).toBeNull();
  });
});

describe('WorkspaceTopBar Edit', () => {
  it('shows Edit beside Help when the job can be changed', () => {
    const onEdit = jest.fn();
    render(<WorkspaceTopBar onBack={jest.fn()} onHelp={jest.fn()} onEdit={onEdit} />);
    fireEvent.press(screen.getByLabelText('Edit this job'));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Edit')).toBeTruthy();
  });

  it('reads "Add details" once the terms are locked', () => {
    render(<WorkspaceTopBar onBack={jest.fn()} onEdit={jest.fn()} editLabel="Add details" />);
    expect(screen.getByLabelText('Add details to this job')).toBeTruthy();
  });

  it('leaves Edit out when there is no handler', () => {
    render(<WorkspaceTopBar onBack={jest.fn()} onHelp={jest.fn()} />);
    expect(screen.queryByTestId('workspace-edit')).toBeNull();
  });
});

describe('WorkspaceHeader top row', () => {
  it('draws back + Help by default', () => {
    render(<WorkspaceHeader {...header} onBack={jest.fn()} onHelp={jest.fn()} />);
    expect(screen.getByTestId('workspace-top-row')).toBeTruthy();
    expect(screen.getByLabelText('Back to My Jobs')).toBeTruthy();
  });

  it('draws no back row when the screen pins it (hideTopBar)', () => {
    render(<WorkspaceHeader {...header} hideTopBar onBack={jest.fn()} onHelp={jest.fn()} />);
    expect(screen.queryByTestId('workspace-top-row')).toBeNull();
    expect(screen.queryByLabelText('Back to My Jobs')).toBeNull();
    // The rest of the header is unchanged.
    expect(screen.getByText('Mount a TV')).toBeTruthy();
    expect(screen.getByText('Step 2 of 5 · Choosing someone')).toBeTruthy();
  });
});

describe('WorkspaceLayout topBar', () => {
  it('renders the top bar outside the scroll view, above the content', () => {
    render(
      <WorkspaceLayout topBar={<WorkspaceTopBar onBack={jest.fn()} onHelp={jest.fn()} />}>
        <Text>Scrolling content</Text>
      </WorkspaceLayout>
    );
    const pinned = screen.getByTestId('workspace-pinned-top');
    const scroll = screen.UNSAFE_getByType(ScrollView);
    // Not a descendant of the scroll view: it stays put while the page scrolls.
    const isInside = (node: any, ancestor: any): boolean => {
      for (let n = node.parent; n; n = n.parent) if (n === ancestor) return true;
      return false;
    };
    expect(isInside(pinned, scroll)).toBe(false);
    expect(isInside(screen.getByText('Scrolling content'), scroll)).toBe(true);
    expect(screen.getByLabelText('Back to My Jobs')).toBeTruthy();
  });

  it('renders no pinned row when no topBar is given', () => {
    render(
      <WorkspaceLayout>
        <Text>Content</Text>
      </WorkspaceLayout>
    );
    expect(screen.queryByTestId('workspace-pinned-top')).toBeNull();
  });
});
