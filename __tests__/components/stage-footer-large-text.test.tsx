/**
 * The pinned footer at large text (Whole-Job Test rerun, 2026-11-29).
 *
 * At 200% text, the poster's hired and silent job page was mostly footer
 * ("Message X" and "Tell us X hasn't replied", each wrapped over three
 * lines), and the header was cut at "Waiting to hear from". At large text the
 * footer now pins only the primary action; the others sit in the body under
 * "What's happening". Normal size is unchanged.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import * as RN from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';
import type { StageAction } from '../../lib/utils/stage-copy-types';

jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/ui/app-modal', () => ({ AppModal: () => null }));

import { StageFooter, StageInlineActions } from '../../components/poster';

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

type Key = 'message' | 'report_no_reply';
const primary: StageAction<Key> = { key: 'message', label: 'Message Sam', kind: 'primary', icon: 'chat-bubble-outline' };
const secondary: StageAction<Key>[] = [{ key: 'report_no_reply', label: "Tell us Sam hasn't replied", kind: 'text' }];

function Page({ onAction = jest.fn() }: { onAction?: (k: Key) => void }) {
  return (
    <RN.View>
      <RN.View testID="body">
        <RN.Text>{"You haven't heard from Sam since Wednesday."}</RN.Text>
        <StageInlineActions secondary={secondary} onAction={onAction} />
      </RN.View>
      <StageFooter primary={primary} secondary={secondary} onAction={onAction} inlineSecondaryAtLargeText />
    </RN.View>
  );
}

describe('StageFooter at large text', () => {
  it('at normal size, pins both actions in the footer and adds nothing to the body', () => {
    windowOf(390, 1);
    render(<Page />);
    expect(screen.queryByTestId('stage-inline-actions')).toBeNull();
    expect(screen.getAllByTestId('stage-action-report_no_reply')).toHaveLength(1);
    expect(screen.getByTestId('pinned-footer')).toBeTruthy();
  });

  it.each([
    ['a browser at 200% (195pt wide)', 195, 1],
    ['a phone at 200% system text', 390, 2],
  ])('on %s, pins only the primary; the rest is in the body, still working', (_label, width, fontScale) => {
    windowOf(width, fontScale);
    const onAction = jest.fn();
    render(<Page onAction={onAction} />);
    const inline = screen.getByTestId('stage-inline-actions');
    // Exactly one "Tell us", and it is in the body, not the footer.
    expect(screen.getAllByTestId('stage-action-report_no_reply')).toHaveLength(1);
    expect(screen.getByTestId('body')).toContainElement(inline);
    expect(screen.getByTestId('pinned-footer')).not.toContainElement(screen.getByTestId('stage-action-report_no_reply'));
    expect(screen.getByTestId('pinned-footer')).toContainElement(screen.getByTestId('stage-action-message'));
    fireEvent.press(screen.getByTestId('stage-action-report_no_reply'));
    expect(onAction).toHaveBeenCalledWith('report_no_reply');
  });

  it('a screen that has not opted in keeps both actions pinned at large text', () => {
    windowOf(195, 1);
    render(<StageFooter primary={primary} secondary={secondary} onAction={jest.fn()} />);
    expect(screen.getByTestId('stage-action-report_no_reply')).toBeTruthy();
  });
});

describe('"or" between alternatives', () => {
  type K = 'repost' | 'repost_this';
  const post: StageAction<K> = { key: 'repost', label: 'Post a new bounty', kind: 'primary' };
  const again: StageAction<K> = { key: 'repost_this', label: 'Repost this bounty', kind: 'accent', orBefore: true };

  it('draws "or" between the two buttons in the footer', () => {
    render(<StageFooter primary={post} secondary={[again]} onAction={jest.fn()} />);
    expect(screen.getByText('Post a new bounty')).toBeTruthy();
    expect(screen.getByTestId('stage-or-divider')).toBeTruthy();
    expect(screen.getByText('or')).toBeTruthy();
    expect(screen.getByText('Repost this bounty')).toBeTruthy();
  });

  it('draws no "or" for actions that are not alternatives', () => {
    render(<StageFooter primary={primary} secondary={secondary} onAction={jest.fn()} />);
    expect(screen.queryByTestId('stage-or-divider')).toBeNull();
  });
});
