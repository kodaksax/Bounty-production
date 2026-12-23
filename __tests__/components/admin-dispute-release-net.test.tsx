/**
 * #1181: a dispute won by the helper now pays like an approval, the amount
 * less the 8% platform fee (20261223200000). The admin's confirm sheet says
 * what the helper actually receives, not just "The helper (release)".
 */
import { fireEvent, render, waitFor, within } from '@testing-library/react-native';
import * as React from 'react';

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: '7' }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn(), canGoBack: () => true }),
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
      id: 7, bountyId: 'b-1', status: 'under_review', reason: 'Work was finished', createdAt: '2026-12-01T10:00:00Z',
    })),
    loadDisputeEvidence: jest.fn(async () => []),
  },
}));
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn(async () => mockBounty) } }));
jest.mock('../../lib/services/cancellation-service', () => ({ cancellationService: { getCancellationById: jest.fn(async () => null) } }));

// eslint-disable-next-line import/first
import AdminDisputeDetailScreenRaw from '../../app/admin/disputes/[id]';
// eslint-disable-next-line import/first
import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';

const Screen = () => (
  <AdminSheetProvider>
    <AdminDisputeDetailScreenRaw />
  </AdminSheetProvider>
);

function text(node: any): string {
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

async function confirmSheetFor(winnerLabel: string) {
  const screen = render(<Screen />);
  fireEvent.press(await screen.findByText('Resolve Dispute'));
  fireEvent.press(screen.getByText(winnerLabel));
  fireEvent.changeText(screen.getByPlaceholderText('Enter resolution details...'), 'Checked the photos');
  fireEvent.press(screen.getByText('Confirm Resolution'));
  const target = await waitFor(() => screen.getByTestId('admin-sheet-target'));
  return text(within(target).toJSON?.() ?? target);
}

beforeEach(() => {
  mockBounty = { id: 'b-1', title: 'Paint a fence', amount: 20, status: 'in_progress', is_for_honor: false };
});

it('a helper win says the helper gets $18.40 after the 8% fee', async () => {
  const said = await confirmSheetFor('Release to helper');
  expect(said).toContain('$20.00');
  expect(said).toContain('The helper: $18.40 after the 8% fee (release)');
});

it('a poster win still says the poster gets the refund', async () => {
  const said = await confirmSheetFor('Refund the poster');
  expect(said).toContain('The poster (refund)');
  expect(said).not.toContain('fee');
});
