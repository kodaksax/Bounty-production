/**
 * Integration tests for the two-step posting flow's post-publish phase
 * (app/screens/CreateBounty/index.tsx).
 *
 * The bounty is already live by the time StepPostPublish renders, so photos,
 * details, location and date are written onto the real row by
 * bountyService.updateBountyDetails. This suite covers the handoff between the
 * detail screens and that write:
 *
 *  - a screen that patches and advances in the SAME tick (StepWhere does
 *    exactly this: geocode the typed address, then continue) must still have
 *    its last patch persisted — reading `detailDraft` from React state at that
 *    point yields the pre-patch value, which silently dropped the coordinates
 *  - several patches dispatched in one tick (the upload hook calls onUploaded
 *    once per photo, synchronously) must all survive
 *  - a failed write must leave the poster on the detail screen with their
 *    edits intact, never report a save that did not happen
 *
 * The step screens themselves are stubbed so the assertions are about the
 * orchestrator's state machine, not each screen's internal UI.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { CONTACT_INFO_ERROR } from '../../lib/utils/bounty-validation';

// ---- controllable test state ----

const mockDraft: any = {
  title: 'Move a couch',
  description: '',
  amount: 0,
  isForHonor: true,
  category: 'errands',
  workType: 'in_person',
  location: '',
  attachments: [],
};

// ---- module mocks ----

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: jest.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));

jest.mock('hooks/useBackHandler', () => ({
  useBackHandler: jest.fn(),
}));

jest.mock('app/hooks/useBountyDraft', () => ({
  useBountyDraft: jest.fn(() => ({
    draft: mockDraft,
    saveDraft: jest.fn(),
    clearDraft: jest.fn().mockResolvedValue(undefined),
    isLoading: false,
  })),
}));

jest.mock('hooks/use-auth-context', () => ({
  useAuthContext: jest.fn(() => ({
    session: { access_token: 'token', user: { id: 'poster-1' } },
  })),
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
  useStripe: jest.fn(() => ({ paymentMethods: [{ id: 'pm_test' }] })),
}));

jest.mock('lib/utils/payment-architecture', () => ({
  shouldFundNewBountiesWithPhase2: jest.fn(() => false),
  shouldUseStripeNativeFunding: jest.fn(() => false),
}));

jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn() },
}));

jest.mock('app/services/bountyService', () => ({
  bountyService: {
    createBounty: jest.fn(),
    deleteBounty: jest.fn(),
    updateBountyDetails: jest.fn(),
  },
}));

const mockInvite = jest.fn();
const mockInviteSkipped = jest.fn();
jest.mock('lib/services/rehire-invite-service', () => ({
  invitePastHelper: (...a: unknown[]) => mockInvite(...a),
  trackRehireInviteSkipped: (...a: unknown[]) => mockInviteSkipped(...a),
}));

const mockGetById = jest.fn();
const mockGetRequests = jest.fn();
const mockGetExact = jest.fn();
jest.mock('lib/services/bounty-service', () => ({
  bountyService: { getById: (...a: unknown[]) => mockGetById(...a) },
}));
jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...a: unknown[]) => mockGetRequests(...a) },
}));
jest.mock('lib/services/bounty-location-service', () => ({
  getBountyExactLocation: (...a: unknown[]) => mockGetExact(...a),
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

// The funding gate pulls in AddMoneyScreen -> expo-image, which needs native
// modules this environment doesn't have. A for-honor bounty never reaches the
// gate, so stub the whole module out. Its behavior is covered by
// create-bounty-flow-insufficient-balance.test.tsx.
jest.mock('app/screens/CreateBounty/PublishFundingGate', () => ({
  PublishFundingGate: () => {
    const { Text } = require('react-native');
    return <Text>PublishFundingGate</Text>;
  },
}));

// Step stubs. Each exposes the same props CreateBountyFlow passes in real
// usage; the "where" and "photos" stubs deliberately reproduce their real
// screens' patch-then-advance timing.
jest.mock('app/screens/CreateBounty/quick/StepTask', () => ({
  StepTask: (props: any) => {
    const { TouchableOpacity, Text } = require('react-native');
    return (
      <TouchableOpacity accessibilityLabel="stub-task-next" onPress={props.onNext}>
        <Text>StepTask</Text>
      </TouchableOpacity>
    );
  },
}));

jest.mock('app/screens/CreateBounty/quick/StepPay', () => ({
  StepPay: (props: any) => {
    const { TouchableOpacity, Text } = require('react-native');
    return (
      <TouchableOpacity accessibilityLabel="stub-publish" onPress={props.onNext}>
        <Text>StepPay</Text>
      </TouchableOpacity>
    );
  },
}));

// The post-publish celebration is purely visual and fades itself out; the stub
// lets a test finish it.
jest.mock('app/screens/CreateBounty/quick/PostCelebration', () => ({
  PostCelebration: (props: any) => {
    const { TouchableOpacity, Text } = require('react-native');
    return (
      <TouchableOpacity accessibilityLabel="stub-celebration-done" onPress={props.onDone}>
        <Text>celebrating</Text>
      </TouchableOpacity>
    );
  },
}));

const mockShouldAsk = jest.fn();
const mockRecordSurface = jest.fn();
jest.mock('lib/onboarding/acquisition-question', () => ({
  shouldAskAcquisition: (...a: unknown[]) => mockShouldAsk(...a),
  recordAcquisitionSurface: (...a: unknown[]) => mockRecordSurface(...a),
  saveAcquisitionSelfReport: jest.fn(),
}));

const mockNotifyBountyPublished = jest.fn();
jest.mock('lib/moments/publishSignal', () => ({
  notifyBountyPublished: (...a: unknown[]) => mockNotifyBountyPublished(...a),
}));
jest.mock('app/screens/CreateBounty/quick/StepPostPublish', () => ({
  StepPostPublish: (props: any) => {
    const { TouchableOpacity, Text, View } = require('react-native');
    return (
      <View>
        <Text>StepPostPublish</Text>
        <Text>{`title:${props.draft.title} applicants:${props.hasApplicants}`}</Text>
        <Text>{`told:${props.toldHelperName ?? 'nobody'}`}</Text>
        <Text>{`heard-about:${props.acquisitionQuestion?.status}`}</Text>
        {/* Renders the summary the poster actually sees, so a save that
            didn't land can't masquerade as one that did. */}
        <Text accessibilityLabel="summary-photos">
          {`photos:${props.draft.attachments?.length ?? 0}`}
        </Text>
        <Text accessibilityLabel="summary-coords">
          {`coords:${props.draft.latitude ?? 'none'}`}
        </Text>
        <TouchableOpacity
          accessibilityLabel="stub-add-where"
          onPress={() => props.onAddDetail('where')}
        >
          <Text>Add location</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityLabel="stub-add-photos"
          onPress={() => props.onAddDetail('photos')}
        >
          <Text>Add photos</Text>
        </TouchableOpacity>
        <TouchableOpacity accessibilityLabel="stub-manage" onPress={props.onManage}>
          <Text>Manage</Text>
        </TouchableOpacity>
      </View>
    );
  },
}));

jest.mock('app/screens/CreateBounty/quick/StepWhere', () => ({
  StepWhere: (props: any) => {
    const { TouchableOpacity, Text, View } = require('react-native');
    return (
      <View>
        <Text>StepWhere</Text>
        <TouchableOpacity
          accessibilityLabel="stub-where-continue"
          onPress={() => {
            // The real screen forward-geocodes the typed address and then
            // advances, both inside one handler.
            props.onUpdate({
              workType: 'in_person',
              location: '123 Main St, Baltimore, MD',
              latitude: 39.29,
              longitude: -76.61,
              neighborhood: 'Federal Hill',
            });
            props.onNext();
          }}
        >
          <Text>Continue</Text>
        </TouchableOpacity>
      </View>
    );
  },
}));

jest.mock('app/screens/CreateBounty/quick/StepPhotos', () => ({
  StepPhotos: (props: any) => {
    const { TouchableOpacity, Text, View } = require('react-native');
    return (
      <View>
        <Text>StepPhotos</Text>
        {props.detailsError ? <Text>{props.detailsError}</Text> : null}
        <TouchableOpacity
          accessibilityLabel="stub-photos-continue"
          onPress={() => {
            // Two uploads land back-to-back in the same tick, then the
            // description edit, then Continue — no render in between.
            props.onUpdate({ attachments: [{ id: 'a1', name: 'one.jpg', uri: 'file:///1' }] });
            props.onUpdate({
              attachments: [
                { id: 'a1', name: 'one.jpg', uri: 'file:///1' },
                { id: 'a2', name: 'two.jpg', uri: 'file:///2' },
              ],
            });
            props.onUpdate({ description: 'Third floor walk-up' });
            props.onNext();
          }}
        >
          <Text>Continue</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityLabel="stub-photos-invalid-continue"
          onPress={() => {
            props.onUpdate({ description: 'Text me at 410-555-1212' });
            props.onNext();
          }}
        >
          <Text>Continue with invalid details</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityLabel="stub-photos-shrink-continue"
          onPress={() => {
            props.onUpdate({ description: 'Sat AM' });
            props.onNext();
          }}
        >
          <Text>Continue with shortened details</Text>
        </TouchableOpacity>
      </View>
    );
  },
}));

jest.mock('app/screens/CreateBounty/quick/StepWhen', () => ({
  StepWhen: (props: any) => {
    const { TouchableOpacity, Text } = require('react-native');
    return (
      <TouchableOpacity accessibilityLabel="stub-when-continue" onPress={props.onNext}>
        <Text>StepWhen</Text>
      </TouchableOpacity>
    );
  },
}));

import { CreateBountyFlow } from 'app/screens/CreateBounty';
import { bountyService } from 'app/services/bountyService';

const mockedService = bountyService as jest.Mocked<typeof bountyService>;

/** Runs the pre-publish steps and leaves the flow on StepPostPublish. */
async function publishThenReachConfirmation() {
  render(<CreateBountyFlow entryPoint="test" />);
  fireEvent.press(screen.getByLabelText('stub-task-next')); // Task -> Location
  fireEvent.press(screen.getByLabelText('stub-where-continue')); // Location -> Compensation
  await act(async () => {
    fireEvent.press(screen.getByLabelText('stub-publish'));
  });
  await waitFor(() => expect(screen.getByText('StepPostPublish')).toBeTruthy());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockShouldAsk.mockResolvedValue(false);
  mockedService.createBounty.mockResolvedValue({
    bounty: { id: 'bounty-1' } as any,
    created: true,
  });
  mockedService.updateBountyDetails.mockResolvedValue({ id: 'bounty-1' } as any);
});

describe('telling a past helper about a repost (#1317)', () => {
  afterEach(() => {
    delete mockDraft.pastHelper;
    delete mockDraft.tellPastHelper;
  });

  it('tells the helper once the job is live, and says so only when the server sent it', async () => {
    mockDraft.pastHelper = { id: 'helper-1', name: 'Ada' };
    mockInvite.mockResolvedValue('sent');
    await publishThenReachConfirmation();
    expect(mockInvite).toHaveBeenCalledTimes(1);
    expect(mockInvite).toHaveBeenCalledWith('bounty-1', 'helper-1');
    await waitFor(() => expect(screen.getByText('told:Ada')).toBeTruthy());
  });

  it('claims nothing when the helper was not told; the job is still posted', async () => {
    mockDraft.pastHelper = { id: 'helper-1', name: 'Ada' };
    mockInvite.mockResolvedValue('not_sent');
    await publishThenReachConfirmation();
    expect(mockInvite).toHaveBeenCalledTimes(1);
    expect(screen.getByText('told:nobody')).toBeTruthy();
  });

  it('tells nobody when the poster turned it off, or when there is no past helper', async () => {
    mockDraft.pastHelper = { id: 'helper-1', name: 'Ada' };
    mockDraft.tellPastHelper = false;
    await publishThenReachConfirmation();
    expect(mockInvite).not.toHaveBeenCalled();
    expect(mockInviteSkipped).toHaveBeenCalledWith('bounty-1', 'turned_off');

    screen.unmount();
    mockInviteSkipped.mockClear();
    delete mockDraft.pastHelper;
    await publishThenReachConfirmation();
    expect(mockInvite).not.toHaveBeenCalled();
    expect(mockInviteSkipped).not.toHaveBeenCalled();
  });
});

describe('post-publish detail saves', () => {
  it('persists a patch applied in the same tick as Continue (geocoded location)', async () => {
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-where'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-where-continue'));
    });

    expect(mockedService.updateBountyDetails).toHaveBeenCalledWith(
      'bounty-1',
      expect.objectContaining({
        location: '123 Main St, Baltimore, MD',
        latitude: 39.29,
        longitude: -76.61,
        neighborhood: 'Federal Hill',
      })
    );

    // ...and the confirmation screen reflects what was saved.
    await waitFor(() => expect(screen.getByLabelText('summary-coords').props.children).toBe('coords:39.29'));
  });

  it('keeps every patch dispatched in one tick (multi-photo upload + details)', async () => {
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });

    const savedDraft = mockedService.updateBountyDetails.mock.calls[0][1];
    expect(savedDraft.attachments).toHaveLength(2);
    expect(savedDraft.description).toBe('Third floor walk-up');

    await waitFor(() => expect(screen.getByLabelText('summary-photos').props.children).toBe('photos:2'));
  });

  it('carries the published draft into the update, not just the edited field', async () => {
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-where'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-where-continue'));
    });

    expect(mockedService.updateBountyDetails.mock.calls[0][1]).toEqual(
      expect.objectContaining({ title: 'Move a couch', isForHonor: true })
    );
  });

  it('keeps the poster on the detail screen when the write fails', async () => {
    mockedService.updateBountyDetails.mockRejectedValue(new Error('network down'));
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });

    // Still on StepPhotos, and the confirmation summary was never advanced to
    // a state the bounty row is not actually in.
    expect(screen.getByText('StepPhotos')).toBeTruthy();
    expect(screen.queryByText('StepPostPublish')).toBeNull();
  });

  it('retries a failed save from the same screen without losing the edits', async () => {
    mockedService.updateBountyDetails.mockRejectedValueOnce(new Error('network down'));
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });

    const retryDraft = mockedService.updateBountyDetails.mock.calls[1][1];
    expect(retryDraft.attachments).toHaveLength(2);
    expect(retryDraft.description).toBe('Third floor walk-up');
    await waitFor(() => expect(screen.getByText('StepPostPublish')).toBeTruthy());
  });

  it('blocks a same-tick invalid details edit by validating the authoritative pending draft', async () => {
    await publishThenReachConfirmation();

    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-invalid-continue'));
    });

    expect(mockedService.updateBountyDetails).not.toHaveBeenCalled();
    expect(screen.getByText(CONTACT_INFO_ERROR)).toBeTruthy();
    expect(screen.getByText('StepPhotos')).toBeTruthy();
  });

  // SBA-03: step 1 now requires "What exactly, and when?". The optional
  // details screen must not strip it from the live bounty afterwards.
  it('refuses to shorten step-1 details below 10 characters', async () => {
    const original = mockDraft.description;
    mockDraft.description = 'One 30-minute walk for a friendly lab, Saturday morning';
    try {
      await publishThenReachConfirmation();

      fireEvent.press(screen.getByLabelText('stub-add-photos'));
      await act(async () => {
        fireEvent.press(screen.getByLabelText('stub-photos-shrink-continue'));
      });

      expect(mockedService.updateBountyDetails).not.toHaveBeenCalled();
      expect(screen.getByText('Keep at least 10 characters about what needs doing, and when.')).toBeTruthy();
      expect(screen.getByText('StepPhotos')).toBeTruthy();
    } finally {
      mockDraft.description = original;
    }
  });
});

// Golden-path experience audit 2026-12-11.
describe('the moment of publishing', () => {
  it('lets the moments queue know only once the celebration has finished', async () => {
    await publishThenReachConfirmation();
    // Announced at publish, the notification ask slid over the celebration.
    expect(mockNotifyBountyPublished).not.toHaveBeenCalled();
    fireEvent.press(screen.getByLabelText('stub-celebration-done'));
    expect(mockNotifyBountyPublished).toHaveBeenCalledTimes(1);
    expect(mockNotifyBountyPublished).toHaveBeenCalledWith('poster-1');
    expect(screen.queryByText('celebrating')).toBeNull();
  });

  it('still lets it know if the flow is left before the celebration ends', async () => {
    await publishThenReachConfirmation();
    screen.unmount();
    expect(mockNotifyBountyPublished).toHaveBeenCalledTimes(1);
    expect(mockNotifyBountyPublished).toHaveBeenCalledWith('poster-1');
  });

  it('publishes a step-1 "when" chip as the schedule it stands for', async () => {
    const original = { description: mockDraft.description, whenChipId: mockDraft.whenChipId };
    mockDraft.description = 'One couch from the living room to the curb. This weekend.';
    mockDraft.whenChipId = 'this_weekend';
    try {
      await publishThenReachConfirmation();
      const published = mockedService.createBounty.mock.calls[0][0] as any;
      expect(published.scheduleType).toBe('scheduled');
      // Saturday, or today when the test runs on a Sunday.
      expect([6, 0]).toContain(new Date(published.startDate).getDay());
      expect(new Date(published.endDate).getDay()).toBe(0);
    } finally {
      Object.assign(mockDraft, original);
    }
  });
});

describe('a draft kept in the composer past its own time (#1350)', () => {
  const publishWith = async (fields: Record<string, unknown>) => {
    const before = { ...mockDraft };
    Object.assign(mockDraft, fields);
    try {
      await publishThenReachConfirmation();
      return mockedService.createBounty.mock.calls[0][0] as any;
    } finally {
      for (const key of Object.keys(fields)) (mockDraft as any)[key] = (before as any)[key];
    }
  };
  const PASSED = { scheduleType: 'scheduled', startDate: '2020-08-12T16:00:00Z', endDate: '2020-08-13T06:59:59Z' };

  it('is not published with a deadline that already passed', async () => {
    const published = await publishWith(PASSED);
    expect(published.endDate).toBeUndefined();
    expect(published.startDate).toBeUndefined();
    expect(published.scheduleType).toBeUndefined();
  });

  it('takes the time its details still say, counted from today', async () => {
    const published = await publishWith({
      ...PASSED,
      description: 'One couch from the living room to the curb. Tomorrow.',
      whenChipId: 'tomorrow',
    });
    expect(published.scheduleType).toBe('scheduled');
    expect(new Date(published.endDate).getTime()).toBeGreaterThan(Date.now());
  });
});

describe('the second chance at "How did you hear about Bounty?"', () => {
  it('waits for the celebration, then stays up across a detail edit', async () => {
    mockShouldAsk.mockResolvedValue(true);
    await publishThenReachConfirmation();
    // The confirmation is mounted underneath the celebration by now.
    expect(mockShouldAsk).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-celebration-done'));
    });
    expect(mockShouldAsk.mock.calls).toEqual([['poster-1', 'first_post']]);
    expect(screen.getByText('heard-about:ask')).toBeTruthy();

    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    expect(screen.queryByText('StepPostPublish')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });
    expect(screen.getByText('heard-about:ask')).toBeTruthy();
    expect(mockRecordSurface.mock.calls).toEqual([['poster-1', 'first_post', 'shown']]);
  });
});

describe('from posting to managing', () => {
  const { analyticsService } = require('lib/services/analytics-service');
  const sent = (event: string) =>
    analyticsService.trackEvent.mock.calls.filter(([name]: [string]) => name === event).map(([, props]: [string, any]) => props);

  it('Manage bounty hands over the new bounty, and both moments are reported once', async () => {
    const onComplete = jest.fn();
    const flow = (isActive: boolean) => (
      <CreateBountyFlow entryPoint="test" entryKind="tab_visit" isActive={isActive} onComplete={onComplete} />
    );
    await publishThenReachConfirmation();
    // Leaving ends the celebration; coming back is what puts the confirmation in front.
    screen.rerender(flow(false));
    expect(sent('posted_confirmation_viewed')).toHaveLength(0);
    mockGetById.mockResolvedValue({ id: 'bounty-1', status: 'open', title: 'Move a couch', description: '', amount: 0, is_for_honor: true });
    mockGetRequests.mockResolvedValue([]);
    mockGetExact.mockResolvedValue(null);
    await act(async () => {
      screen.rerender(flow(true));
    });
    screen.rerender(flow(false));
    await act(async () => {
      screen.rerender(flow(true));
    });
    expect(sent('posted_confirmation_viewed')).toEqual([expect.objectContaining({ bounty_id: 'bounty-1' })]);

    fireEvent.press(screen.getByLabelText('stub-manage'));
    expect(onComplete).toHaveBeenCalledWith('bounty-1');
    expect(sent('posted_confirmation_tapped')).toEqual([expect.objectContaining({ bounty_id: 'bounty-1', action: 'manage' })]);
  });
});

describe('coming back to the confirmation', () => {
  const onRestart = jest.fn();
  const flow = (isActive: boolean) => (
    <CreateBountyFlow entryPoint="test" entryKind="tab_visit" isActive={isActive} onRestart={onRestart} />
  );
  const row = { id: 'bounty-1', status: 'open', title: 'Move a couch', description: '', amount: 0, is_for_honor: true };

  async function leaveAndReturn(whileAway: () => void = () => {}) {
    await publishThenReachConfirmation();
    screen.rerender(flow(true));
    whileAway();
    screen.rerender(flow(false));
    await act(async () => {
      screen.rerender(flow(true));
    });
  }

  beforeEach(() => {
    mockGetById.mockResolvedValue(row);
    mockGetRequests.mockResolvedValue([]);
    mockGetExact.mockResolvedValue(null);
  });

  it('ends the celebration on leave and still shows the posted bounty', async () => {
    await leaveAndReturn();
    expect(screen.getByText('StepPostPublish')).toBeTruthy();
    expect(screen.queryByText('celebrating')).toBeNull();
    expect(mockNotifyBountyPublished).toHaveBeenCalledTimes(1);
    expect(onRestart).not.toHaveBeenCalled();
  });

  it('saves details over edits made on the bounty page, not over the published copy', async () => {
    mockGetById.mockResolvedValue({ ...row, title: 'Move two couches' });
    await leaveAndReturn();
    expect(screen.getByText('title:Move two couches applicants:false')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('stub-add-photos'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('stub-photos-continue'));
    });
    expect(mockedService.updateBountyDetails.mock.calls[0][1].title).toBe('Move two couches');
  });

  it('keeps an open detail screen open', async () => {
    await leaveAndReturn(() => fireEvent.press(screen.getByLabelText('stub-add-photos')));
    expect(screen.getByText('StepPhotos')).toBeTruthy();
  });

  it('locks the details once someone has applied', async () => {
    mockGetRequests.mockResolvedValue([{ id: 'r1' }]);
    await leaveAndReturn(() => fireEvent.press(screen.getByLabelText('stub-add-photos')));
    expect(screen.getByText('title:Move a couch applicants:true')).toBeTruthy();
  });

  it.each([
    ['taken down', null],
    ['hired', { ...row, status: 'in_progress', accepted_by: 'h1' }],
  ])('starts a fresh post when the bounty was %s', async (_name, live) => {
    mockGetById.mockResolvedValue(live);
    await leaveAndReturn();
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it('keeps the confirmation when the bounty cannot be read', async () => {
    mockGetById.mockRejectedValue(new Error('offline'));
    await leaveAndReturn();
    expect(screen.getByText('StepPostPublish')).toBeTruthy();
    expect(onRestart).not.toHaveBeenCalled();
  });
});
