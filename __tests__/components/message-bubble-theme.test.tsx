/**
 * #1208: the other person's chat bubble was hard-coded graphite (#2A2E35) with
 * white text, the only dark surface in the light theme. In light mode it is now
 * a white card with ink text and a hairline; dark mode keeps the graphite
 * bubble and white text. Your own bubble stays brand green in both.
 */
import { render } from '@testing-library/react-native';
import React from 'react';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('expo-image', () => ({ Image: 'Image' }));

let mockTheme = lightTheme;
jest.mock('../../lib/themes/AppThemeContext', () => ({
  useAppThemeContext: () => ({ theme: mockTheme }),
}));

import { MessageBubble } from '../../components/MessageBubble';

// The jest setup stubs StyleSheet.flatten, so merge the style arrays here.
const merge = (style: any): Record<string, any> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(merge)) : style || {};
const flat = (node: any) => merge(node.props.style);

describe('MessageBubble follows the theme (#1208)', () => {
  it('light mode: the other side is a white card with ink text', () => {
    mockTheme = lightTheme;
    const { getByTestId, getByText } = render(
      <MessageBubble id="m1" text="On my way" isUser={false} />
    );
    const bubble = flat(getByTestId('message-bubble-other'));
    expect(bubble.backgroundColor).toBe(lightTheme.surface);
    expect(bubble.borderColor).toBe(lightTheme.borderSubtle);
    expect(bubble.backgroundColor).not.toBe('#2A2E35');
    expect(flat(getByText('On my way')).color).toBe(lightTheme.text);
  });

  it('light mode: a quoted reply on the other side stays readable', () => {
    mockTheme = lightTheme;
    const { getByText } = render(
      <MessageBubble
        id="m2"
        text="Yes"
        isUser={false}
        replyTo={{ id: 'm1', senderLabel: 'You', text: 'Can you come at 3?' }}
      />
    );
    expect(flat(getByText('You')).color).toBe(lightTheme.primaryLight);
    expect(flat(getByText('Can you come at 3?')).color).not.toMatch(/^rgba\(255, ?255, ?255/);
  });

  it('dark mode is unchanged: graphite bubble, white text', () => {
    mockTheme = darkTheme;
    const { getByTestId, getByText } = render(
      <MessageBubble id="m1" text="On my way" isUser={false} />
    );
    expect(flat(getByTestId('message-bubble-other')).backgroundColor).toBe('#2A2E35');
    expect(flat(getByText('On my way')).color).toBe(darkTheme.onPrimary);
  });

  it('your own bubble stays brand green with white text', () => {
    for (const theme of [lightTheme, darkTheme]) {
      mockTheme = theme;
      const { getByTestId, getByText, unmount } = render(
        <MessageBubble id="m1" text="Thanks!" isUser status="sent" />
      );
      expect(flat(getByTestId('message-bubble-user')).backgroundColor).toBe('#008E2A');
      expect(flat(getByText('Thanks!')).color).toBe(theme.onPrimary);
      unmount();
    }
  });
});
