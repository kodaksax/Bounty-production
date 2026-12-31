/**
 * The job page header at large text (feat/home-your-jobs-large-text).
 *
 * The Whole-Job Test saw it at 200% text: Help clipped off the right edge,
 * the title cut to "Remov…" beside the photo tile, the Message icon outside
 * its button, and "What's happening" below the first screen. At large text
 * (system font scale 130%+, or a screen under 330pt wide, which is what a
 * browser at 200% reports) the header row wraps, the title gets the whole
 * width on up to 3 lines, and the step line comes straight after it.
 */
import { render, screen } from '@testing-library/react-native';
import React from 'react';
import * as RN from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/ui/app-modal', () => ({ AppModal: () => null }));

import { PosterButton, WorkspaceHeader } from '../../components/poster';

/** jest.setup.js mocks react-native's StyleSheet, so flatten by hand. */
function flat(style: unknown): Record<string, unknown> {
  const list = ([] as unknown[]).concat(style as never).flat(Infinity as 1);
  return list.reduce<Record<string, unknown>>((acc, s) => (s && typeof s === 'object' ? { ...acc, ...(s as object) } : acc), {});
}

const dims = RN.useWindowDimensions as jest.Mock;
let restore: (() => void) | null = null;
function windowOf(width: number, fontScale: number) {
  const original = dims.getMockImplementation();
  dims.mockImplementation(() => ({ width, height: 844, scale: 2, fontScale }));
  restore = () => dims.mockImplementation(original);
}
afterEach(() => {
  restore?.();
  restore = null;
});

const TITLE = '[shoal] s11 Remove old furniture from my garage';
const STAGE = 'Step 2 of 5 · Choosing help';

function header() {
  return render(
    <WorkspaceHeader
      onBack={jest.fn()}
      onHelp={jest.fn()}
      icon="work-outline"
      title={TITLE}
      meta="$60 · Posted Nov 22"
      side="posted"
      step={2}
      stage={STAGE}
    />
  );
}

/** Text nodes inside the header, in screen order. */
function textsInOrder(): string[] {
  return screen
    .getByTestId('workspace-header')
    .findAll((n) => typeof n.props?.children === 'string' && (n.type as unknown) === 'Text')
    .map((n) => n.props.children as string);
}

describe.each([
  ['200% system text', 390, 2],
  ['a browser zoomed to 200% (195pt wide)', 195, 1],
])('at large text: %s', (_label, width, fontScale) => {
  beforeEach(() => windowOf(width, fontScale));

  it('wraps the top row, so Help moves under the back link instead of off the edge', () => {
    header();
    const topRow = screen.getByTestId('workspace-top-row');
    expect(flat(topRow.props.style).flexWrap).toBe('wrap');
    expect(flat(screen.getByTestId('workspace-help').props.style).maxWidth).toBe('100%');
    expect(screen.getByTestId('workspace-back').props.accessibilityLabel).toBe('Back to My Jobs');
  });

  it('gives the title the whole width, on up to 3 lines, with the step line right under it', () => {
    header();
    expect(screen.getByTestId('workspace-header-large')).toBeTruthy();
    expect(screen.getByTestId('workspace-title').props.numberOfLines).toBe(3);
    const order = textsInOrder();
    expect(order.indexOf(STAGE)).toBe(order.indexOf(TITLE) + 1);
  });

  it('matches the large-text snapshot', () => {
    expect(header().toJSON()).toMatchSnapshot();
  });
});

it('keeps the photo beside the title at normal text', () => {
  windowOf(390, 1);
  header();
  expect(screen.queryByTestId('workspace-header-large')).toBeNull();
  expect(screen.getByText('My Jobs')).toBeTruthy();
  const order = textsInOrder();
  // Normal size is unchanged: the step line closes the header, after the bar.
  expect(order[order.length - 1]).toBe(STAGE);
});

it("a button's icon never shrinks: a long label wraps beside it instead", () => {
  render(<PosterButton kind="quiet" icon="chat-bubble-outline" label="Message shoal_hunter_12" testID="msg" />);
  const icon = screen.getByTestId('msg').findAll((n) => n.props?.name === 'chat-bubble-outline')[0];
  expect(flat(icon.props.style).flexShrink).toBe(0);
  // A one-word username wraps inside the button instead of pushing out of it.
  const label = screen.getByText('Message shoal_hunter_12');
  expect(flat(label.props.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
});
