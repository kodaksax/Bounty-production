/**
 * A poster reads a helper's whole offer message (#1078): up to 1,000
 * characters, a few lines at a time with "Read more", in body size so the
 * facts about the person stay close.
 */
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/tabs/postings-screen',
  useGlobalSearchParams: () => ({}),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
jest.mock('../../components/ui/avatar', () => {
  const R = require('react');
  const Pass = ({ children }: any) => R.createElement(R.Fragment, null, children);
  return { Avatar: Pass, AvatarImage: () => null, AvatarFallback: Pass };
});

import { ApplicantProfile } from '../../components/poster';

const long = 'I have moved furniture for six years and own a dolly and straps. '.repeat(12).trim();

it('a long note opens fully and is set in body size', () => {
  const { getByTestId, getByText } = render(
    <ApplicantProfile name="Maria G" note={`“${long}”`} facts={[]} />
  );
  const note = getByTestId('applicant-note');
  expect(note.props.numberOfLines).toBe(8);
  expect(note.props.children).toBe(`“${long}”`);
  expect(note.props.style).toMatchObject({ fontSize: 17 });
  fireEvent.press(getByText('Read more'));
  expect(getByTestId('applicant-note').props.numberOfLines).toBeUndefined();
});

it('a short note stays a large quote with no toggle', () => {
  const { getByTestId, queryByText } = render(<ApplicantProfile name="Maria G" note="“Free Saturday.”" facts={[]} />);
  expect(getByTestId('applicant-note').props.style).toMatchObject({ fontSize: 20 });
  expect(queryByText('Read more')).toBeNull();
});
