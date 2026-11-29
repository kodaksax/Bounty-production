/**
 * The take-home on the screens a helper sees before offering
 * (feat/helper-take-home): the feed card, the job detail it opens, and the
 * offer sheet. Rendered with the real components; services are stubbed.
 *
 * Regression: before this branch the card and job detail showed "$30" and
 * "View & Apply" / "Apply for Bounty" only; the fee first appeared after hire.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';
import { JARGON } from '../helpers/jargon';

const mockProfile: { profile: { username: string } | null; loading: boolean } = { profile: null, loading: true };

jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('../../components/ui/avatar', () => ({
  Avatar: ({ children }: { children?: React.ReactNode }) => children ?? null,
  AvatarImage: () => null,
  AvatarFallback: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => mockProfile }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ isEmailVerified: true, session: { user: { id: 'helper-1' } } }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({ run: jest.fn(), visible: false, onCancel: jest.fn(), onSaved: jest.fn() }),
}));
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn(async () => null) } }));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn(async () => []), create: jest.fn() },
}));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/storage-service', () => ({ storageService: {} }));
jest.mock('../../components/bounty-trust-signals', () => ({ BountyTrustSignals: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));
jest.mock('../../components/zip-location-modal', () => ({ ZipLocationModal: () => null }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));

// eslint-disable-next-line import/first
import { BountyListItem } from '../../components/bounty-list-item';
// eslint-disable-next-line import/first
import { BountyDetailModal } from '../../components/bountydetailmodal';
// eslint-disable-next-line import/first
import { ApplicationPitchModal } from '../../components/application-pitch-modal';

const HOW_PAID_30 =
  "When Lee says the job is done, $28.50 goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank.";

function detail(over: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    title: 'Mow the lawn',
    price: 30,
    distance: 2,
    user_id: 'poster-1',
    username: 'Lee',
    // Present so the modal's detail fetch doesn't run.
    schedule_type: 'flexible',
    skills_required: 'none',
    location: 'Elm St',
    attachments: [],
    payment_architecture_version: 1,
    ...over,
  } as never;
}

afterEach(() => {
  mockProfile.profile = null;
  mockProfile.loading = true;
});

describe('feed card', () => {
  it('keeps the reward, adds "You get $28.50", and says "See job"', () => {
    const { getByText, queryByText, getByTestId, getByLabelText } = render(
      <BountyListItem id="job-1" title="Mow the lawn" username="Lee" price={30} distance={2} />
    );
    expect(getByText('$30')).toBeTruthy();
    expect(getByTestId('feed-take-home').props.children).toBe('You get $28.50');
    expect(getByText('See job')).toBeTruthy();
    expect(getByLabelText('See job: Mow the lawn')).toBeTruthy();
    expect(queryByText('View & Apply')).toBeNull();
  });

  it('honor jobs get no take-home line', () => {
    const { queryByTestId } = render(
      <BountyListItem id="job-2" title="Help" username="Lee" price={0} distance={2} isForHonor />
    );
    expect(queryByTestId('feed-take-home')).toBeNull();
  });
});

describe('job detail (the modal the feed opens)', () => {
  it('shows Pays / Bounty\'s fee / You get and "Offer to do this job"', () => {
    mockProfile.loading = false;
    const { getByTestId, getByText, queryByText } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    const rows = getByTestId('detail-take-home-rows');
    expect(rows.children).toHaveLength(3);
    expect(getByText('Pays')).toBeTruthy();
    expect(getByText('$30.00')).toBeTruthy();
    expect(getByText("Bounty's fee (5%)")).toBeTruthy();
    expect(getByText('−\u2060$1.50')).toBeTruthy();
    expect(getByText('You get')).toBeTruthy();
    expect(getByText('$28.50')).toBeTruthy();
    expect(getByTestId('detail-take-home-how-paid').props.children).toBe(HOW_PAID_30);
    expect(getByText('Offer to do this job')).toBeTruthy();
    expect(queryByText('Apply for Bounty')).toBeNull();
  });

  it('holds the sentence back until the poster\'s profile has loaded (no username on the payload)', () => {
    const { queryByTestId, getByTestId, rerender } = render(
      <BountyDetailModal bounty={detail({ username: undefined })} onClose={jest.fn()} />
    );
    // The rows need only the amount; the sentence names the poster.
    expect(getByTestId('detail-take-home-rows')).toBeTruthy();
    expect(queryByTestId('detail-take-home-how-paid')).toBeNull();
    mockProfile.profile = { username: 'Lee' };
    mockProfile.loading = false;
    act(() => {
      rerender(<BountyDetailModal bounty={detail({ username: undefined })} onClose={jest.fn()} />);
    });
    expect(getByTestId('detail-take-home-how-paid').props.children).toBe(HOW_PAID_30);
  });

  it('a v2/v3 job keeps the rows but makes no wallet promise', () => {
    mockProfile.loading = false;
    const { getByTestId, queryByTestId } = render(
      <BountyDetailModal bounty={detail({ payment_architecture_version: 3 })} onClose={jest.fn()} />
    );
    expect(getByTestId('detail-take-home-rows')).toBeTruthy();
    expect(queryByTestId('detail-take-home-how-paid')).toBeNull();
  });

  it('the notice and message box are capped so the job keeps room at large text; the button stays outside', () => {
    // 200% text on staging (195x422): the pinned section filled the whole card
    // and the take-home could not be reached.
    mockProfile.loading = false;
    const { getByTestId, getByText } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    const notes = getByTestId('detail-offer-notes');
    const style = Array.isArray(notes.props.style) ? Object.assign({}, ...notes.props.style) : notes.props.style;
    expect(typeof style.maxHeight).toBe('number');
    expect(style.maxHeight).toBeGreaterThan(0);
    let node: { parent?: unknown; props?: { testID?: string } } | null = getByText('Offer to do this job') as never;
    let insideNotes = false;
    while (node) {
      if (node.props?.testID === 'detail-offer-notes') insideNotes = true;
      node = (node.parent as typeof node) ?? null;
    }
    expect(insideNotes).toBe(false);
  });

  it('the poster viewing their own job sees no take-home', () => {
    mockProfile.loading = false;
    const { queryByTestId } = render(
      <BountyDetailModal bounty={detail({ user_id: 'helper-1' })} onClose={jest.fn()} />
    );
    expect(queryByTestId('detail-take-home')).toBeNull();
  });

  it('"We\'ll tell you either way" is not shown while othersToldOnHire is off', () => {
    mockProfile.loading = false;
    const { queryByTestId } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    expect(queryByTestId('offer-told-either-way')).toBeNull();
  });

  it('nothing on the offer area uses jargon', () => {
    mockProfile.loading = false;
    const { toJSON } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    const texts: string[] = [];
    const walk = (n: unknown): void => {
      if (n == null) return;
      if (typeof n === 'string') return void texts.push(n);
      if (Array.isArray(n)) return n.forEach(walk);
      const node = n as { props?: Record<string, unknown>; children?: unknown };
      for (const k of ['placeholder', 'accessibilityLabel']) {
        const v = node.props?.[k];
        if (typeof v === 'string') texts.push(v);
      }
      walk(node.children);
    };
    walk(toJSON());
    const offerArea = texts.filter((t) => /offer|fee|You get|Pays|wallet|poster|work|chosen/i.test(t));
    expect(offerArea.length).toBeGreaterThan(5);
    for (const t of offerArea) expect(t).not.toMatch(JARGON);
  });
});

describe('offer sheet (public job page)', () => {
  function sheet(releasesToWallet: boolean) {
    return render(
      <ApplicationPitchModal
        visible
        bounty={{ amount: 35, is_for_honor: false }}
        netEarnings={33.25}
        grossAmount={35}
        isSubmitting={false}
        onCancel={jest.fn()}
        onSubmit={jest.fn()}
        jobTitle="Mow the lawn"
        posterName="Lee"
        releasesToWallet={releasesToWallet}
      />
    );
  }

  it('$35: Pays $35.00 / Bounty\'s fee (5%) −$1.75 / You get $33.25, then how it reaches them', () => {
    const { getByText, getByTestId, queryByTestId } = sheet(true);
    expect(getByText('$35.00')).toBeTruthy();
    expect(getByText("Bounty's fee (5%)")).toBeTruthy();
    expect(getByText('−\u2060$1.75')).toBeTruthy();
    expect(getByText('$33.25')).toBeTruthy();
    expect(getByTestId('offer-take-home-how-paid').props.children).toBe(
      "When Lee says the job is done, $33.25 goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank."
    );
    expect(queryByTestId('offer-told-either-way')).toBeNull();
  });

  it('no wallet sentence when the release goes another way', () => {
    const { queryByTestId, getByText } = sheet(false);
    expect(getByText('$33.25')).toBeTruthy();
    expect(queryByTestId('offer-take-home-how-paid')).toBeNull();
  });

  it('the sheet is capped to the space AppModal leaves, so its top (title, take-home) stays reachable', () => {
    // Staging 390x844: the title sat 110px above the screen and the sheet did
    // not scroll, because the cap was read outside AppModal's context (null).
    const { getByText } = sheet(true);
    // The card is the title's nearest ancestor with the sheet's rounded top.
    const flat = (n: { props?: { style?: unknown } }) =>
      Object.assign({}, ...[n.props?.style].flat(Infinity as 1).filter(Boolean)) as Record<string, unknown>;
    let node = getByText('Offer to do “Mow the lawn”') as unknown as { parent?: unknown; props?: { style?: unknown } } | null;
    while (node && flat(node).borderTopLeftRadius !== 20) node = (node.parent as typeof node) ?? null;
    expect(node).not.toBeNull();
    const style = flat(node!);
    expect(typeof style.maxHeight).toBe('number');
    expect(style.maxHeight).toBeGreaterThan(0);
  });

  it('send still sends', () => {
    const onSubmit = jest.fn();
    const { getByText } = render(
      <ApplicationPitchModal
        visible
        bounty={{ amount: 35 }}
        netEarnings={33.25}
        grossAmount={35}
        isSubmitting={false}
        onCancel={jest.fn()}
        onSubmit={onSubmit}
      />
    );
    fireEvent.press(getByText('Send offer'));
    expect(onSubmit).toHaveBeenCalledWith(null);
  });
});
