/**
 * Whole-Job Test E2E-03: on web the composer's frosted BlurView covered the text box.
 *
 * react-native-web renders BlurView as an absolutely positioned div with
 * backdrop-filter. View and Text get `position: relative` from react-native-web,
 * TextInput does not, and a positioned box paints above a non-positioned one
 * whatever the DOM order. So the blur sat on top of the <textarea>, blurred its
 * placeholder and took every click. The browser check lives in
 * e2e/chat-composer.spec.ts; this keeps the two ingredients of the fix in CI:
 *   1. every full-cover BlurView ignores touches (pointerEvents="none"), and
 *   2. the composer's TextInput is positioned and stacked above the blur.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import React from 'react';
import { render } from '@testing-library/react-native';
import * as RN from 'react-native';
import { StyleSheet } from 'react-native';

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: 'Image' }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../hooks/useMessages', () => ({
  useMessages: () => ({
    messages: [], loading: false, error: null,
    sendMessage: jest.fn(), retryMessage: jest.fn(), pinMessage: jest.fn(),
    unpinMessage: jest.fn(), copyMessage: jest.fn(),
  }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'self' }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => ({ profile: null }) }));
jest.mock('../../hooks/useSocketStub', () => ({ useTypingIndicator: () => ({ current: new Set() }) }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isPicking: false, isUploading: false }),
}));
jest.mock('../../lib/services/blocking-service', () => ({ blockingService: {} }));
jest.mock('../../lib/services/supabase-messaging', () => ({ generateInitials: () => 'AB' }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAvoidingScreen: ({ children }: any) => children,
}));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/EmojiPicker', () => ({ EmojiPicker: () => null }));
jest.mock('../../components/PinnedMessageHeader', () => ({ PinnedMessageHeader: () => null }));
jest.mock('../../components/MessageBubble', () => ({ MessageBubble: () => null }));
jest.mock('../../components/MessageActions', () => ({ MessageActions: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));

import { ChatDetailScreen } from '../../app/tabs/chat-detail-screen';

const conversation = {
  id: 'conv', realConversationId: 'conv', name: 'Alice', isGroup: false,
  participantIds: ['self', 'alice'], messages: [],
};

beforeAll(() => {
  // The composer is all this test needs; the list renders only its header/footer.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the ES namespace is read-only
  require('react-native').FlatList = React.forwardRef(function FlatListStub({ ListHeaderComponent, ListFooterComponent }: any, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToOffset: jest.fn(), scrollToEnd: jest.fn(), scrollToIndex: jest.fn() }));
    return <RN.View>{ListHeaderComponent}{ListFooterComponent}</RN.View>;
  });
});

describe('chat composer blur layering', () => {
  it('lets taps through every blur in the composer', () => {
    const ui = render(<ChatDetailScreen conversation={conversation as any} />);
    const blurs = ui.UNSAFE_root.findAll(node => node.type === ('BlurView' as any));
    // The "+" button and the input pill each have one.
    expect(blurs).toHaveLength(2);
    for (const blur of blurs) expect(blur.props.pointerEvents).toBe('none');
  });

  it('stacks the text box above the pill blur (positioned, with a zIndex)', () => {
    const ui = render(<ChatDetailScreen conversation={conversation as any} />);
    const style = StyleSheet.flatten(ui.getByLabelText('Message input field').props.style);
    expect(style.position).toBe('relative');
    expect(style.zIndex).toBeGreaterThan(0);
  });
});

/** Every `<BlurView ... absoluteFill ... />` in app/ and components/ must ignore touches. */
describe('full-cover BlurViews', () => {
  const root = path.resolve(__dirname, '../..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name === 'node_modules' || name === '__tests__') continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx$/.test(name)) files.push(full);
    }
  };
  walk(path.join(root, 'app'));
  walk(path.join(root, 'components'));

  const offenders: string[] = [];
  let found = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/<BlurView\b[^>]*>/g)) {
      if (!/absoluteFill/.test(match[0])) continue;
      found += 1;
      if (!/pointerEvents=["{']+none/.test(match[0])) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${path.relative(root, file)}:${line}`);
      }
    }
  }

  it('are found by the scan', () => {
    expect(found).toBeGreaterThan(0);
  });

  it('all set pointerEvents="none"', () => {
    expect(offenders).toEqual([]);
  });
});
