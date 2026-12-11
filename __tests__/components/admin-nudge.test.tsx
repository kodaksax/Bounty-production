/**
 * Nudges on the Today inbox (OPS-03, prompt 12): a row a person can unblock
 * shows "Nudge poster / helper" and its last nudge with the delivery outcome;
 * tapping previews the server's exact copy in the confirm sheet and sends it;
 * a second nudge inside 24h is refused in words; a failed history read is
 * "couldn't check", never "not nudged". "Message poster" (the operator's own
 * chat) is gone from the console.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockOptions = jest.fn();
const mockSend = jest.fn();
const mockHistory = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useLocalSearchParams: () => ({}),
}));
jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));
jest.mock('../../components/admin/AdminHeader', () => ({ AdminHeader: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../lib/admin/nudgeClient', () => ({
  ...jest.requireActual('../../lib/admin/nudgeClient'),
  nudgeClient: {
    fetchOptions: (...a: unknown[]) => mockOptions(...a),
    send: (...a: unknown[]) => mockSend(...a),
    history: (...a: unknown[]) => mockHistory(...a),
  },
}));

import { TodayInbox } from '../../app/admin/today';
import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';
import type { AttentionItem } from '../../lib/admin/needsAttentionClient';
import { NudgeError, mapOptions, mapRecord } from '../../lib/admin/nudgeClient';

// jest.setup.js's react-native mock has no SectionList / RefreshControl. The
// screen reads them off the module at render time, so add plain stand-ins.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const RN = require('react-native');
RN.RefreshControl = function RefreshControlStub() {
  return null;
};
RN.SectionList = function SectionListStub({
  sections,
  renderItem,
  renderSectionHeader,
  keyExtractor,
  ListHeaderComponent,
  ListFooterComponent,
  ListEmptyComponent,
}: any) {
  return (
    <RN.View>
      {ListHeaderComponent}
      {sections.length
        ? sections.map((s: any) => (
            <RN.View key={s.title}>
              {renderSectionHeader?.({ section: s })}
              {s.data.map((item: any, index: number) => (
                <RN.View key={keyExtractor(item)}>
                  {renderItem({ item, index, section: s })}
                </RN.View>
              ))}
            </RN.View>
          ))
        : ListEmptyComponent}
      {ListFooterComponent}
    </RN.View>
  );
};

const P = 'poster-1';
const H = 'helper-1';

function row(over: Partial<AttentionItem>): AttentionItem {
  return {
    key: 'B7:b-none',
    bucket: 'B7',
    urgency: 'this_week',
    source: 'open_listings',
    bountyId: 'b-none',
    userId: null,
    posterId: P,
    helperId: null,
    title: 'Fix a fence',
    cls: 'external',
    waitingOn: 'system',
    since: null,
    ageHours: 130,
    dueAt: null,
    amount: 40,
    count: null,
    reason: 'Open 5 days with no offers',
    suggestedAction: '',
    queue: null,
    facts: {},
    snoozedUntil: null,
    snoozeNote: null,
    ...over,
  };
}

const ITEMS = [
  row({}),
  row({
    key: 'B4:b-quiet',
    bucket: 'B4',
    bountyId: 'b-quiet',
    title: 'Paint a shed',
    userId: H,
    helperId: H,
    waitingOn: 'helper',
    urgency: 'today',
  }),
  row({
    key: 'B8:b-pay',
    bucket: 'B8',
    bountyId: 'b-pay',
    title: 'Paid job',
    waitingOn: 'admin',
    urgency: 'this_week',
  }),
];

const recentNudge = (over: Record<string, unknown> = {}) =>
  mapRecord({
    nudge_id: 'n1',
    bounty_id: 'b-quiet',
    user_id: H,
    role: 'helper',
    template: 'helper_silent',
    title: 'How is "Paint a shed" going?',
    body: 'b',
    sent_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    next_allowed_at: new Date(Date.now() + 21 * 3_600_000).toISOString(),
    nudges_sent: 1,
    outcome: { state: 'sent', seen: true },
    ...over,
  })!;

const OPTIONS = mapOptions({
  bounty_id: 'b-none',
  exists: true,
  title: 'Fix a fence',
  people: [{ user_id: P, role: 'poster', username: 'sam' }],
  options: [
    {
      template: 'poster_unopened_offers',
      user_id: P,
      role: 'poster',
      eligible: false,
      refusal: 'There are no unopened offers on this job now.',
    },
    {
      template: 'poster_no_offers',
      user_id: P,
      role: 'poster',
      username: 'sam',
      eligible: true,
      title: 'No offers yet on "Fix a fence"',
      body: 'A photo, a clear time or a few more details help helpers say yes. It only takes a minute.',
      opens: 'Edit this job',
    },
  ],
  recent: [],
});

function Screen() {
  return (
    <AdminSheetProvider>
      <TodayInbox
        state={
          {
            data: { items: ITEMS, sources: [] },
            isLoading: false,
            isRefreshing: false,
            error: null,
            refetch: jest.fn(),
          } as never
        }
        cls="external"
        onClassChange={jest.fn()}
      />
    </AdminSheetProvider>
  );
}

beforeEach(() => {
  mockOptions.mockReset().mockResolvedValue(OPTIONS);
  mockSend.mockReset();
  mockHistory.mockReset().mockResolvedValue([recentNudge()]);
});

it('shows Nudge buttons only where a person can unblock the job, with the last nudge and its outcome', async () => {
  const screen = render(<Screen />);
  await waitFor(() => expect(mockHistory).toHaveBeenCalled());
  // History is read once for the nudgeable rows, not the money row.
  expect(mockHistory.mock.calls[0][0].sort()).toEqual(['b-none', 'b-quiet']);

  expect(await screen.findByText('Nudge poster')).toBeTruthy();
  // The quiet helper was nudged 3h ago: the button waits, the row says what happened.
  expect(screen.getByLabelText('Nudge helper: Nudge again in 21h')).toBeTruthy();
  expect(screen.getByText(/Sent · seen in the app/)).toBeTruthy();
  expect(screen.getByText(/Nudged the helper 3h ago/)).toBeTruthy();
  // The payment row waits on us: no nudge.
  expect(screen.getAllByText(/^Nudge /)).toHaveLength(2);
});

it('previews the exact copy in the confirm sheet, then sends with a note saying where from', async () => {
  mockSend.mockResolvedValue({
    nudgeId: 'n2',
    title: 'No offers yet on "Fix a fence"',
    body: 'b',
    sentAt: new Date().toISOString(),
    nextAllowedAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    notificationId: 'nt',
    outboxId: 'ob',
  });
  const screen = render(<Screen />);
  fireEvent.press(await screen.findByText('Nudge poster'));

  expect(await screen.findByText('Nudge the poster?')).toBeTruthy();
  expect(screen.getByText('@sam (poster)')).toBeTruthy();
  expect(screen.getByText('No offers yet on "Fix a fence"')).toBeTruthy();
  expect(
    screen.getByText(
      'A photo, a clear time or a few more details help helpers say yes. It only takes a minute.'
    )
  ).toBeTruthy();
  expect(screen.getByText('Edit this job')).toBeTruthy();
  expect(mockOptions).toHaveBeenCalledWith('b-none');

  await act(async () => {
    fireEvent.press(screen.getByTestId('admin-sheet-confirm'));
  });
  await waitFor(() => expect(mockSend).toHaveBeenCalled());
  const [bountyId, userId, template, note] = mockSend.mock.calls[0];
  expect([bountyId, userId, template]).toEqual(['b-none', P, 'poster_no_offers']);
  expect(note).toBe('From Today: No offers yet. Open 5 days with no offers');
  expect(await screen.findByText('Nudge sent')).toBeTruthy();
  // The row's history is re-read so the new nudge shows.
  await waitFor(() => expect(mockHistory.mock.calls.length).toBeGreaterThanOrEqual(2));
});

it("a second nudge inside 24h is refused with the server's words", async () => {
  mockSend.mockRejectedValue(
    new NudgeError(
      'Already nudged about this job 2h ago. One nudge per person per job every 24 hours; the next can go after 12 Dec 06:35 UTC.',
      'BN429',
      '2026-12-12T06:35:14Z'
    )
  );
  const screen = render(<Screen />);
  fireEvent.press(await screen.findByText('Nudge poster'));
  await screen.findByText('Nudge the poster?');
  await act(async () => {
    fireEvent.press(screen.getByTestId('admin-sheet-confirm'));
  });
  expect(await screen.findByText('Already nudged today')).toBeTruthy();
  expect(screen.getByText(/the next can go after 12 Dec 06:35 UTC/)).toBeTruthy();
});

it('says why when no reminder fits, and sends nothing', async () => {
  mockOptions.mockResolvedValue(
    mapOptions({
      ...{ bounty_id: 'b-none', exists: true, title: 'Fix a fence' },
      people: [{ user_id: P, role: 'poster' }],
      options: [
        {
          template: 'poster_no_offers',
          user_id: P,
          role: 'poster',
          eligible: false,
          refusal: 'This job already has offers.',
        },
      ],
      recent: [],
    })
  );
  const screen = render(<Screen />);
  fireEvent.press(await screen.findByText('Nudge poster'));
  expect(await screen.findByText('No reminder fits the poster right now')).toBeTruthy();
  expect(screen.getByText('This job already has offers.')).toBeTruthy();
  expect(mockSend).not.toHaveBeenCalled();
});

it('a failed history read is "couldn\'t check", not "never nudged"', async () => {
  mockHistory.mockRejectedValue(new Error('admin role required'));
  const screen = render(<Screen />);
  expect(await screen.findByText("Couldn't check past nudges to the poster")).toBeTruthy();
  expect(screen.getByText("Couldn't check past nudges to the helper")).toBeTruthy();
});

it("no admin screen opens the operator's personal chat any more", () => {
  const roots = ['app/admin', 'components/admin'].map(d => path.resolve(__dirname, '../..', d));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8');
        if (/MESSAGES\.WITH_USER|['"`]\/tabs\/messenger\/user|["'`>]Message poster/.test(src))
          offenders.push(path.relative(process.cwd(), p));
      }
    }
  };
  roots.forEach(walk);
  expect(offenders).toEqual([]);
});
