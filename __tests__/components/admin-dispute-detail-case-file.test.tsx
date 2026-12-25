/**
 * #1081 (admin enhancement, screenshots of the dispute screens): the dispute
 * detail printed the job's raw status enum ("in_progress") and gave no way to
 * the job's case file, where the timeline, messages, offers and money are.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import * as React from 'react';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: '7' }),
  useRouter: () => ({ push: mockPush, back: jest.fn(), replace: jest.fn(), canGoBack: () => true }),
}));
jest.mock('../../lib/admin-context', () => ({ useAdmin: () => ({ isAdmin: true, isLoading: false }) }));
jest.mock('../../components/admin/AdminHeader', () => ({ AdminHeader: () => null }));
jest.mock('../../components/disputes/evidence-content', () => ({ EvidenceContent: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return { KeyboardAwareScrollView: ({ children }: any) => <View>{children}</View> };
});

let mockBounty: any;
jest.mock('../../lib/services/dispute-service', () => ({
  disputeService: {
    getDisputeById: jest.fn(async () => ({
      id: 7,
      bountyId: 'b-1',
      status: 'under_review',
      reason: 'Communication breakdown',
      createdAt: '2026-10-31T16:43:02Z',
    })),
    loadDisputeEvidence: jest.fn(async () => []),
  },
}));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: jest.fn(async () => mockBounty) },
}));
jest.mock('../../lib/services/cancellation-service', () => ({
  cancellationService: { getCancellationById: jest.fn(async () => null) },
}));

// eslint-disable-next-line import/first
import AdminDisputeDetailScreenRaw from '../../app/admin/disputes/[id]';
// eslint-disable-next-line import/first
import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';

// The admin layout provides the confirm/notice sheet every admin screen uses.
const AdminDisputeDetailScreen = () => (
  <AdminSheetProvider>
    <AdminDisputeDetailScreenRaw />
  </AdminSheetProvider>
);

function allText(node: any): string {
  const out: string[] = [];
  const walk = (n: any) => {
    if (n == null) return;
    if (typeof n === 'string') return void out.push(n);
    if (Array.isArray(n)) return n.forEach(walk);
    walk(n.children);
  };
  walk(node);
  return out.join(' ');
}

beforeEach(() => {
  mockPush.mockClear();
  mockBounty = { id: 'b-1', title: 'Competitor Research Report', amount: 10, status: 'in_progress' };
});

it('shows the job status as a badge, never the raw enum', async () => {
  const screen = render(<AdminDisputeDetailScreen />);
  const badge = await screen.findByTestId('dispute-bounty-status');
  expect(allText(screen.toJSON())).not.toContain('in_progress');
  expect(allText(badge.children).toLowerCase()).toContain('in progress');
});

it('links to the job case file', async () => {
  const screen = render(<AdminDisputeDetailScreen />);
  fireEvent.press(await screen.findByTestId('dispute-open-case-file'));
  expect(mockPush).toHaveBeenCalledWith('/admin/bounty/b-1');
});

it('says Unknown and offers no link when the job could not be read', async () => {
  mockBounty = null;
  const screen = render(<AdminDisputeDetailScreen />);
  await waitFor(() => expect(allText(screen.toJSON())).toContain('Communication breakdown'));
  expect(allText(screen.toJSON())).toContain('Unknown');
  expect(screen.queryByTestId('dispute-open-case-file')).toBeNull();
});
