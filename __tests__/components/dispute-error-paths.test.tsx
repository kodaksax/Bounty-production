/**
 * Error paths when opening a dispute (error-handling audit 2026-12-04):
 *
 *  - HUN-06: evidence that didn't save is reported, with the dispute that was
 *    created, and can be retried without picking the files again; submitting
 *    is blocked while files are still uploading.
 *  - HUN-07 / POS-14: "a dispute is already active" closes the form and opens
 *    that dispute instead of "Please try again" forever.
 *  - INF-01: a cancellation dispute whose hold could not be placed says so.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
let mockCanGoBack = true;
// Draws with native image and video modules; evidence-content.test.tsx covers it.
jest.mock('../../components/disputes/evidence-content', () => ({ EvidenceContent: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: mockBack, canGoBack: () => mockCanGoBack }),
  useLocalSearchParams: () => ({ id: 'job-a' }),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('lib/supabase', () => ({ isSupabaseConfigured: true, supabase: { from: jest.fn(), rpc: jest.fn() } }));

const mockUpload = { pickAttachment: jest.fn(), isUploading: false };
jest.mock('../../hooks/use-attachment-upload', () => ({ useAttachmentUpload: () => mockUpload }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAvoidingScreen: ({ children }: any) => children,
  KeyboardAwareScrollView: ({ children }: any) => children,
}));

const mockCreateWorkflowDispute = jest.fn();
const mockCreateDispute = jest.fn();
const mockUploadEvidence = jest.fn();
jest.mock('lib/services/dispute-service', () => {
  const actual = jest.requireActual('lib/services/dispute-service');
  return {
    ...actual,
    disputeService: {
      createWorkflowDispute: (...a: unknown[]) => mockCreateWorkflowDispute(...a),
      createDispute: (...a: unknown[]) => mockCreateDispute(...a),
      uploadEvidence: (...a: unknown[]) => mockUploadEvidence(...a),
      getDisputeByCancellationId: jest.fn(async () => null),
      getDisputeByBountyId: jest.fn(async () => null),
      loadDisputeEvidence: jest.fn(async () => []),
    },
  };
});
const mockShowToast = jest.fn();
jest.mock('../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockShowToast(...a) }));

// dispute screen dependencies
const JOB = { id: 'job-a', title: 'Paint the fence', status: 'in_progress', poster_id: 'poster-1', user_id: 'poster-1', accepted_by: 'helper-1', amount: 40 };
let mockCancellation: unknown = null;
jest.mock('hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'poster-1' } } }) }));
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn(async () => JOB) } }));
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: { getCancellationByBountyId: jest.fn(async () => mockCancellation) },
}));
jest.mock('lib/services/completion-service', () => ({ completionService: { getSubmission: jest.fn(async () => null) } }));
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('lib/services/attachment-service', () => ({ attachmentService: {} }));
jest.mock('expo-document-picker', () => ({}));
jest.mock('expo-image-picker', () => ({}));
// Every icon renders nothing. Listing the icons by name broke this test as
// soon as the screen gained one (#1062 adds MessageCircle to the dispute
// screen); which icons a screen draws is not what this test is about.
jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return new Proxy(
    { __esModule: true },
    { get: (target, name) => (name in target || typeof name !== 'string' || name === 'then' ? (target as any)[name] : Icon) }
  );
});

import { WorkflowDisputeModal } from '../../components/workflow-dispute-modal';
import DisputeScreen from '../../app/bounty/[id]/dispute';
import { DisputeAlreadyActiveError } from '../../lib/services/dispute-service';

const ALL = { includeHiddenElements: true } as const;

beforeEach(() => {
  jest.clearAllMocks();
  mockUpload.isUploading = false;
  mockCancellation = null;
  mockCanGoBack = true;
  // Confirm every "Submit Dispute?" dialog; other alerts just record.
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    (buttons as { text?: string; onPress?: () => void }[] | undefined)
      ?.find((b) => b.text === 'Submit Dispute')
      ?.onPress?.();
  });
});

function renderModal() {
  const props = {
    visible: true,
    bountyId: 'job-a',
    bountyTitle: 'Paint the fence',
    initiatorId: 'helper-1',
    respondentId: 'poster-1',
    stage: 'in_progress' as const,
    onClose: jest.fn(),
    onDisputeCreated: jest.fn(),
  };
  const utils = render(<WorkflowDisputeModal {...props} />);
  return { ...utils, props };
}

/** info → reason → evidence (one written statement) → confirm. */
function fillToConfirm() {
  fireEvent.press(screen.getByText('Continue'));
  fireEvent.press(screen.getByText('Communication breakdown'));
  fireEvent.changeText(
    screen.getByPlaceholderText('Describe the issue in detail (minimum 20 characters)...'),
    'No reply for five days now.'
  );
  fireEvent.press(screen.getByText('Continue'));
  fireEvent.changeText(screen.getByPlaceholderText('Type a statement...'), 'They stopped answering on Monday.');
  fireEvent.press(screen.getAllByLabelText('Add')[0]);
  fireEvent.press(screen.getByText('Review'));
}

describe('WorkflowDisputeModal', () => {
  it('HUN-06: reports evidence that did not save and retries just that item', async () => {
    const { props } = renderModal();
    fillToConfirm();
    const statement = expect.objectContaining({ type: 'text', content: 'They stopped answering on Monday.' });
    mockCreateWorkflowDispute.mockResolvedValue({
      id: 'd-1',
      status: 'open',
      failedEvidence: [{ id: 'text-1', type: 'text', content: 'They stopped answering on Monday.', uploadedAt: 'x' }],
    });

    fireEvent.press(screen.getByText('Submit Dispute'));

    await waitFor(() => expect(props.onDisputeCreated).toHaveBeenCalledWith('d-1'));
    expect(mockCreateWorkflowDispute.mock.calls[0][5]).toEqual([statement]);
    const toast = mockShowToast.mock.calls[mockShowToast.mock.calls.length - 1][0];
    expect(toast).toEqual(
      expect.objectContaining({ tone: 'error', message: "Dispute filed, but 1 piece of evidence didn't save." })
    );
    expect(toast.action.label).toBe('Try again');

    mockUploadEvidence.mockResolvedValue(true);
    toast.action.onPress();
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenLastCalledWith(expect.objectContaining({ tone: 'success', message: 'Evidence saved.' }))
    );
    expect(mockUploadEvidence).toHaveBeenCalledTimes(1);
    expect(mockUploadEvidence).toHaveBeenCalledWith('d-1', 'helper-1', expect.objectContaining({ type: 'text' }));
  });

  it('HUN-06: no toast when every piece of evidence saved', async () => {
    const { props } = renderModal();
    fillToConfirm();
    mockCreateWorkflowDispute.mockResolvedValue({ id: 'd-2', status: 'open' });

    fireEvent.press(screen.getByText('Submit Dispute'));

    await waitFor(() => expect(props.onDisputeCreated).toHaveBeenCalledWith('d-2'));
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('HUN-06: will not submit while a file is still uploading', () => {
    mockUpload.isUploading = true;
    renderModal();
    fillToConfirm();

    expect(screen.getByText('Uploading files…')).toBeTruthy();
    let submit = screen.getByText('Uploading files…').parent;
    while (submit && typeof submit.props.onPress !== 'function') submit = submit.parent;
    expect(submit?.props.disabled).toBe(true);
    // Even if the press got through, nothing is created.
    submit?.props.onPress();
    expect(Alert.alert).toHaveBeenCalledWith('Still uploading', expect.any(String));
    expect(mockCreateWorkflowDispute).not.toHaveBeenCalled();
  });

  it('HUN-07: an active dispute closes the form and opens it, instead of "try again"', async () => {
    const { props } = renderModal();
    fillToConfirm();
    mockCreateWorkflowDispute.mockRejectedValue(new DisputeAlreadyActiveError('d-77'));

    fireEvent.press(screen.getByText('Submit Dispute'));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dispute/d-77'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onDisputeCreated).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'This job already has an open dispute. Opening it now.' })
    );
    const titles = (Alert.alert as jest.Mock).mock.calls.map((c) => c[0]);
    expect(titles).not.toContain("Couldn't create dispute");
    expect(titles).not.toContain('Something went wrong');
  });
});

describe('Report a problem screen', () => {
  it('#1202: opened by a link, Back goes to the job instead of nowhere', async () => {
    mockCanGoBack = false;
    render(<DisputeScreen />);
    fireEvent.press(await screen.findByLabelText('Go back', ALL));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/bounty/[id]', params: { id: 'job-a' } });
    expect(mockBack).not.toHaveBeenCalled();
  });

  async function send(text: string) {
    render(<DisputeScreen />);
    const field = await screen.findByPlaceholderText('Describe the issue in detail...', ALL);
    fireEvent.changeText(field, text);
    fireEvent.press(screen.getByText('Send report', ALL));
  }

  it('POS-14: an active dispute opens it, and is not shown as a failure', async () => {
    mockCreateWorkflowDispute.mockRejectedValue(new DisputeAlreadyActiveError('d-88'));

    await send('The helper has not replied since Saturday.');

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dispute/d-88'));
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'This job already has an open dispute. Opening it now.' })
    );
    const titles = (Alert.alert as jest.Mock).mock.calls.map((c) => c[0]);
    expect(titles).not.toContain("Couldn't send your report");
  });

  it('INF-01: a dispute whose payment freeze is missing says so', async () => {
    mockCancellation = { id: 'c-1', bountyId: 'job-a', status: 'pending', requesterType: 'hunter' };
    mockCreateDispute.mockResolvedValue({ id: 'd-5', status: 'open', reason: 'r', holdPlaced: false });

    await send('The helper asked to cancel after finishing half the work.');

    await waitFor(() => expect(mockCreateDispute).toHaveBeenCalled());
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({
          tone: 'error',
          message: "Report sent, but we couldn't freeze the job's payment automatically. We've flagged it for our support team.",
        })
      )
    );
  });
});
