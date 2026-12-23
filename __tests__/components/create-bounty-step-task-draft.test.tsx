/**
 * SBA-03: step 1's "What exactly, and when?" answer is the bounty description.
 * This drives the REAL StepTask and the REAL useBountyDraft (over an in-memory
 * storage) through the composer, to prove the answer survives what drafts
 * have always survived: going on to step 2 and back, and leaving and
 * returning to the composer. It also checks that a template tap fills in the
 * example and advances to step 2 on its own (2026-12-07), and that step 2's
 * Edit comes back to it. Later steps are stubbed.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo } from 'react-native';

(AccessibilityInfo as unknown as { announceForAccessibility: jest.Mock }).announceForAccessibility =
  jest.fn();

const mockStore = new Map<string, string>();
jest.mock('lib/storage', () => ({
  storage: {
    getItem: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => {
      mockStore.set(k, v);
    }),
    removeItem: jest.fn(async (k: string) => {
      mockStore.delete(k);
    }),
  },
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));
jest.mock('hooks/useBackHandler', () => ({ useBackHandler: jest.fn() }));
jest.mock('hooks/use-auth-context', () => ({
  useAuthContext: jest.fn(() => ({ session: { access_token: 'token', user: { id: 'poster-1' } } })),
}));
jest.mock('hooks/use-email-verification', () => ({
  useEmailVerification: jest.fn(() => ({
    isEmailVerified: true,
    canPostBounties: true,
    userEmail: 'poster@example.com',
  })),
}));
jest.mock('lib/wallet-context', () => ({
  useWallet: jest.fn(() => ({ balance: 0, createEscrow: jest.fn() })),
}));
jest.mock('lib/stripe-context', () => ({
  useStripe: jest.fn(() => ({ paymentMethods: [] })),
}));
jest.mock('lib/utils/payment-architecture', () => ({
  shouldFundNewBountiesWithPhase2: jest.fn(() => false),
  shouldUseStripeNativeFunding: jest.fn(() => false),
}));
jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn() },
}));
jest.mock('app/services/bountyService', () => ({
  bountyService: { createBounty: jest.fn(), deleteBounty: jest.fn(), updateBountyDetails: jest.fn() },
}));
jest.mock('lib/services/bounty-payments-service', () => ({
  bountyPaymentsService: { createBountyPayment: jest.fn(), cancelBountyPayment: jest.fn() },
}));
jest.mock('lib/services/offline-queue-service', () => ({
  offlineQueueService: { getOnlineStatus: jest.fn(() => true) },
}));
jest.mock('lib/services/stripe-service', () => ({
  stripeService: { confirmPaymentSecure: jest.fn() },
}));
jest.mock('app/screens/CreateBounty/PublishFundingGate', () => ({
  PublishFundingGate: () => null,
}));
jest.mock('app/screens/CreateBounty/quick/StepWhere', () => ({
  StepWhere: (props: any) => {
    const { TouchableOpacity, Text, View } = require('react-native');
    return (
      <View>
        <Text>StepWhere</Text>
        <TouchableOpacity accessibilityLabel="stub-where-back" onPress={props.onBack}>
          <Text>Back</Text>
        </TouchableOpacity>
        {props.onEditTask ? (
          <TouchableOpacity accessibilityLabel="stub-where-edit-task" onPress={props.onEditTask}>
            <Text>Edit</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  },
}));
jest.mock('app/screens/CreateBounty/quick/StepPay', () => ({ StepPay: () => null }));
jest.mock('app/screens/CreateBounty/quick/StepPhotos', () => ({ StepPhotos: () => null }));
jest.mock('app/screens/CreateBounty/quick/StepWhen', () => ({ StepWhen: () => null }));
jest.mock('app/screens/CreateBounty/quick/StepPostPublish', () => ({ StepPostPublish: () => null }));
jest.mock('app/screens/CreateBounty/quick/PostCelebration', () => ({ PostCelebration: () => null }));

import { seedBountyDraftTitle } from 'app/hooks/useBountyDraft';
import { CreateBountyFlow } from 'app/screens/CreateBounty';
import { analyticsService } from 'lib/services/analytics-service';

const DETAIL_LABEL = 'What exactly, and when?';
const EXAMPLE = 'Dead battery in my driveway, I have jumper cables, this morning before 10am';
const DETAIL = 'One 30-minute walk for my beagle, Sunday at 8am';

const savedDraft = () => JSON.parse(mockStore.get('bounty-draft-v1:poster-1') ?? '{}');

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
});

describe('step 1 details in the composer draft', () => {
  it('a template tap fills the example and goes to step 2; Edit, Back and a remount keep the details', async () => {
    const first = render(<CreateBountyFlow entryPoint="test" entryKind="tab_visit" isActive />);
    await waitFor(() => expect(screen.getByLabelText('Jumpstart my car, suggested $25')).toBeTruthy());

    fireEvent.press(screen.getByLabelText('Jumpstart my car, suggested $25'));

    // Straight to step 2, with the template's example saved as the details.
    await waitFor(() => expect(screen.getByText('StepWhere')).toBeTruthy());
    expect(savedDraft()).toEqual(
      expect.objectContaining({ title: 'Jumpstart my car', description: EXAMPLE, detailExampleId: 'jumpstart_car', amount: 25 })
    );
    const trackEvent = analyticsService.trackEvent as jest.Mock;
    const completed = trackEvent.mock.calls.filter(([e]) => e === 'post_step_completed');
    expect(completed).toHaveLength(1);
    expect(completed[0][1]).toEqual(
      expect.objectContaining({
        step_index: 1,
        advance_trigger: 'template',
        template_id: 'jumpstart_car',
        details_source: 'template_example',
        example_edited: false,
      })
    );
    expect(trackEvent.mock.calls.filter(([e]) => e === 'post_title_typed')[0][1]).toEqual(
      expect.objectContaining({ char_count: 'Jumpstart my car'.length })
    );

    // Edit on step 2 comes back to step 1 with the example, Next enabled.
    fireEvent.press(screen.getByLabelText('stub-where-edit-task'));
    await waitFor(() => expect(screen.getByLabelText(DETAIL_LABEL).props.value).toBe(EXAMPLE));
    expect(screen.getByLabelText('Next').props.accessibilityState).toEqual({ disabled: false });

    await act(async () => {
      fireEvent.changeText(screen.getByLabelText(DETAIL_LABEL), DETAIL);
    });
    await waitFor(() => expect(savedDraft().description).toBe(DETAIL));

    fireEvent.press(screen.getByLabelText('Next'));
    await waitFor(() => expect(screen.getByText('StepWhere')).toBeTruthy());
    const nextCompleted = trackEvent.mock.calls.filter(([e]) => e === 'post_step_completed');
    expect(nextCompleted[nextCompleted.length - 1][1]).toEqual(
      expect.objectContaining({ advance_trigger: 'next', details_source: 'template_edited', example_edited: true })
    );

    fireEvent.press(screen.getByLabelText('stub-where-back'));
    await waitFor(() => expect(screen.getByLabelText(DETAIL_LABEL).props.value).toBe(DETAIL));

    // Leave the composer and come back: the draft resumes with the details.
    first.unmount();
    render(<CreateBountyFlow entryPoint="test" entryKind="tab_visit" />);
    await waitFor(() => expect(screen.getByLabelText(DETAIL_LABEL).props.value).toBe(DETAIL));
    expect(screen.getByLabelText('What do you need done?').props.value).toBe('Jumpstart my car');
  });
});

describe('"When do you need it?" chips in the composer draft', () => {
  it('a resumed draft keeps the chip text, and the next chip still replaces it', async () => {
    const first = render(<CreateBountyFlow entryPoint="test" entryKind="tab_visit" />);
    await waitFor(() => expect(screen.getByLabelText('What do you need done?')).toBeTruthy());

    await act(async () => {
      fireEvent.changeText(screen.getByLabelText('What do you need done?'), 'Take trash to dump');
    });
    fireEvent.press(screen.getByTestId('step-task-when-tomorrow'));
    await waitFor(() => expect(savedDraft().description).toBe('Take trash to dump, tomorrow.'));
    expect(savedDraft().whenChipId).toBe('tomorrow');
    expect(screen.getByLabelText('Next').props.accessibilityState).toEqual({ disabled: false });

    first.unmount();
    render(<CreateBountyFlow entryPoint="test" entryKind="tab_visit" />);
    await waitFor(() =>
      expect(screen.getByLabelText(DETAIL_LABEL).props.value).toBe('Take trash to dump, tomorrow.')
    );
    expect(screen.getByTestId('step-task-when-tomorrow').props.accessibilityState).toEqual({ selected: true });

    fireEvent.press(screen.getByTestId('step-task-when-this_weekend'));
    await waitFor(() => expect(savedDraft().description).toBe('Take trash to dump, this weekend.'));
  });
});

describe("Search's \"Post this\" (entry_point search_fallback)", () => {
  it('opens step 1 with the title filled and the details focused, without counting that as a tap', async () => {
    // What Search's "Post this" writes (components/search/post-from-search.ts).
    await seedBountyDraftTitle('poster-1', 'Take trash to dump');
    const focused: string[] = [];
    render(<CreateBountyFlow entryPoint="search_fallback" entryKind="cta" />, {
      createNodeMock: (element: React.ReactElement) => ({
        focus: () => focused.push((element.props as { accessibilityLabel?: string }).accessibilityLabel ?? ''),
        scrollTo: () => {},
      }),
    });

    await waitFor(() => expect(focused).toEqual([DETAIL_LABEL]));
    expect(screen.getByLabelText('What do you need done?').props.value).toBe('Take trash to dump');
    expect(screen.getByTestId('step-task-when-chips')).toBeTruthy();

    // The focus lands; it is the app's, not the poster's.
    fireEvent(screen.getByLabelText(DETAIL_LABEL), 'focus');
    const names = (analyticsService.trackEvent as jest.Mock).mock.calls.map((c: unknown[]) => c[0]);
    expect(names).not.toContain('post_field_focused');
    expect(names).not.toContain('bounty_started');
  });

  it('any other entry point leaves focus alone', async () => {
    // What Search's "Post this" writes (components/search/post-from-search.ts).
    await seedBountyDraftTitle('poster-1', 'Take trash to dump');
    const focused: string[] = [];
    render(<CreateBountyFlow entryPoint="need_help_tab" entryKind="tab_visit" />, {
      createNodeMock: (element: React.ReactElement) => ({
        focus: () => focused.push((element.props as { accessibilityLabel?: string }).accessibilityLabel ?? ''),
        scrollTo: () => {},
      }),
    });
    await waitFor(() => expect(screen.getByLabelText('What do you need done?').props.value).toBe('Take trash to dump'));
    await new Promise((r) => setTimeout(r, 400));
    expect(focused).toEqual([]);
  });
});
