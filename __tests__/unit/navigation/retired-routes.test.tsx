/**
 * Screens that were replaced but still had an address (#1176, #1204, #1239).
 * Old links land on the live screen; nothing in the app points at them.
 */
import { render } from '@testing-library/react-native';
import fs from 'node:fs';
import path from 'node:path';
import * as React from 'react';

const mockRedirect = jest.fn();
jest.mock('expo-router', () => ({
  Redirect: (props: { href: string }) => {
    mockRedirect(props.href);
    return null;
  },
}));

import OldMessengerRoute from '../../../app/tabs/messenger/index';
import OldPostingsRoute from '../../../app/tabs/postings-screen';

const ROOT = path.resolve(__dirname, '../../..');
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) ? [file] : [];
  });

beforeEach(() => mockRedirect.mockClear());

it('the old combined postings screen opens the Post tab', () => {
  render(<OldPostingsRoute />);
  expect(mockRedirect).toHaveBeenCalledWith('/tabs/bounty-app?tab=postings');
});

it('the old inbox opens the inbox', () => {
  render(<OldMessengerRoute />);
  expect(mockRedirect).toHaveBeenCalledWith('/tabs/messenger-screen');
});

it('nothing in the app links to a retired address', () => {
  // As a quoted path: comments may still tell the story.
  const retired = /['"`]\/(tabs\/(postings-screen|choose-people-screen|messenger)|dispute\/create)(['"`?])/;
  const linking = ['app', 'components', 'hooks', 'lib', 'providers']
    .flatMap(sources)
    .filter((file) => retired.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  expect(linking).toEqual([]);
});
