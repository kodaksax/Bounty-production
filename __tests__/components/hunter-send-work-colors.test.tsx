/**
 * The helper's "Tell <poster> it's done" screen (H.8,
 * app/in-progress/[bountyId]/hunter/review-and-verify.tsx): the page is the
 * darker colour and the note box the lighter one, in both modes.
 *
 *   light: page = background (cream)        box = surface (white)
 *   dark:  page = background (darkest navy) box = surfaceSecondary (lighter navy)
 */
import { render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockTheme = lightTheme;
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: mockTheme }) }));
jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('../../hooks/useSafeBack', () => ({ FEED_FALLBACK: '/', useSafeBack: () => jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children, style, testID }: any) => {
    const { View } = require('react-native');
    return <View style={style} testID={testID}>{children}</View>;
  },
}));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { ScrollView, View } = require('react-native');
  return {
    KeyboardAvoidingScreen: ({ children }: any) => <View>{children}</View>,
    KeyboardAwareScrollView: (props: any) => <ScrollView {...props} />,
  };
});
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => ({ HunterDashboardSkeleton: () => null }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../components/ui/dispute-frozen-banner', () => ({ DisputeFrozenBanner: () => null }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: () => ({ pickAttachment: jest.fn(), isUploading: false, isPicking: false }),
}));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter-1' } } }) }));
jest.mock('../../hooks/useBountyLifecycle', () => ({
  useBountyLifecycle: () => ({ otherParty: { name: 'Lee' } }),
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter-1' }));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: jest.fn(async () => ({ id: 'b1', title: 'Mow', amount: 30, is_for_honor: false, poster_id: 'p1' })) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn(async () => [{ id: 'r1', status: 'accepted' }]) },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: { getSubmission: jest.fn(async () => null), submitCompletion: jest.fn() },
}));
jest.mock('../../lib/services/dispute-service', () => ({
  disputeService: { getDisputeByBountyId: jest.fn(async () => null) },
}));

import HunterReviewAndVerifyScreen from '../../app/in-progress/[bountyId]/hunter/review-and-verify';

/** Flatten a style prop (arrays, nested arrays, falsy entries) into one object. */
function flat(style: any): Record<string, any> {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flat));
  return style;
}

async function renderScreen() {
  render(<HunterReviewAndVerifyScreen />);
  await waitFor(() => expect(screen.getByTestId('hunter-send-work')).toBeTruthy());
  const page = flat(screen.getByTestId('hunter-send-work').props.style);
  const box = flat(screen.getByLabelText('Note for Lee').props.style);
  return { page: page.backgroundColor, box: box.backgroundColor };
}

describe('H.8 send-work colours', () => {
  afterEach(() => {
    mockTheme = lightTheme;
  });

  it('light mode: cream page, white note box', async () => {
    mockTheme = lightTheme;
    const { page, box } = await renderScreen();
    expect(page).toBe(lightTheme.background);
    expect(box).toBe(lightTheme.surface);
    expect(page).not.toBe(box);
  });

  it('dark mode: darkest navy page, lighter navy note box', async () => {
    mockTheme = darkTheme;
    const { page, box } = await renderScreen();
    expect(page).toBe(darkTheme.background);
    expect(box).toBe(darkTheme.surfaceSecondary);
    expect(page).not.toBe(box);
  });
});
