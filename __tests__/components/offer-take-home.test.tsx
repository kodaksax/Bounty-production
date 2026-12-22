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
import { Dimensions } from 'react-native';
import { JARGON } from '../helpers/jargon';
import { FOCUS_POLICY } from '../../lib/constants/focus-policy';

const mockProfile: { profile: { username: string } | null; loading: boolean } = { profile: null, loading: true };

// Live updates have their own tests; unmocked, this opens a real socket.
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  ...jest.requireActual('../../hooks/useRealtimeRefresh'),
  useRealtimeRefresh: jest.fn(),
}));
jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('../../components/ui/avatar', () => ({
  Avatar: ({ children }: { children?: React.ReactNode }) => children ?? null,
  AvatarImage: () => null,
  AvatarFallback: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush, back: jest.fn() }) }));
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
jest.mock('../../hooks/useBountyTrustSignals', () => ({
  useBountyTrustSignals: () => ({ fundingState: null, posterLine: '', idVerified: false }),
}));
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
// eslint-disable-next-line import/first
import { howPaymentWorks, TakeHomeBox } from '../../components/hunter/take-home-box';
// eslint-disable-next-line import/first
import { consumeTrustContentSurface, trackTrustContentViewed } from '../../lib/analytics/trust-content';
// eslint-disable-next-line import/first
import { analyticsService } from '../../lib/services/analytics-service';
// eslint-disable-next-line import/first
import { describeTakeHome } from '../../lib/utils/hunter-stage-copy';
// eslint-disable-next-line import/first
import * as fs from 'fs';
// eslint-disable-next-line import/first
import * as path from 'path';

const HOW_PAID_30 =
  "When Lee says the job is done, $27.60 goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank.";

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
  it('keeps the reward, adds "You get $27.60", and says "See job"', () => {
    const { getByText, queryByText, getByTestId, getByLabelText } = render(
      <BountyListItem id="job-1" title="Mow the lawn" username="Lee" price={30} distance={2} />
    );
    expect(getByText('$30')).toBeTruthy();
    expect(getByTestId('feed-take-home').props.children).toBe('You get $27.60');
    expect(getByText('See job')).toBeTruthy();
    expect(getByLabelText('See job: Mow the lawn')).toBeTruthy();
    expect(queryByText('View & Apply')).toBeNull();
    expect(getByText('posted a job')).toBeTruthy();
    expect(queryByText('posted a bounty')).toBeNull();
  });

  it('honor jobs get no take-home line', () => {
    const { queryByTestId } = render(
      <BountyListItem id="job-2" title="Help" username="Lee" price={0} distance={2} isForHonor />
    );
    expect(queryByTestId('feed-take-home')).toBeNull();
  });
});

describe('job detail (the modal the feed opens)', () => {
  it('leads with "You get", with the reward and fee under it', () => {
    mockProfile.loading = false;
    const { getByTestId, getByText, queryByTestId } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    expect(getByText('You get')).toBeTruthy();
    expect(getByTestId('detail-take-home-net').props.children).toBe('$27.60');
    expect(getByText('of $30 · 8% fee')).toBeTruthy();
    expect(queryByTestId('detail-take-home')).toBeNull();
  });

  it('a tap shows Pays / Bounty\'s fee / You get, and the button says "Offer to do this job"', () => {
    mockProfile.loading = false;
    const { getByTestId, getByText, getAllByText, queryByText } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    fireEvent.press(getByTestId('detail-take-home-toggle'));
    const rows = getByTestId('detail-take-home-rows');
    expect(rows.children).toHaveLength(3);
    expect(getByText('Pays')).toBeTruthy();
    expect(getByText('$30.00')).toBeTruthy();
    expect(getByText("Bounty's fee (8%)")).toBeTruthy();
    expect(getByText('−\u2060$2.40')).toBeTruthy();
    // The headline and the last row.
    expect(getAllByText('You get')).toHaveLength(2);
    expect(getAllByText('$27.60')).toHaveLength(2);
    expect(getByTestId('detail-take-home-how-paid').props.children).toBe(HOW_PAID_30);
    expect(getByText('Offer to do this job')).toBeTruthy();
    expect(queryByText('Apply for Bounty')).toBeNull();
  });

  it('holds the sentence back until the poster\'s profile has loaded (no username on the payload)', () => {
    const { queryByTestId, getByTestId, rerender } = render(
      <BountyDetailModal bounty={detail({ username: undefined })} onClose={jest.fn()} />
    );
    fireEvent.press(getByTestId('detail-take-home-toggle'));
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
    fireEvent.press(getByTestId('detail-take-home-toggle'));
    expect(getByTestId('detail-take-home-rows')).toBeTruthy();
    expect(queryByTestId('detail-take-home-how-paid')).toBeNull();
  });

  describe('large text: the safety line scrolls with the job; only the button is pinned', () => {
    // 200% text on staging (195x422): pinned, they filled the whole card and
    // the job (and its take-home) could not be reached.
    type Node = { parent?: unknown; props?: { testID?: string } } | null;
    const within = (node: Node, testID: string) => {
      for (let n = node; n; n = (n.parent as Node) ?? null) if (n.props?.testID === testID) return true;
      return false;
    };
    const windowAt = (width: number, height: number, fontScale = 1) =>
      jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale });
    afterEach(() => jest.restoreAllMocks());

    it.each([
      ['390x844, normal text', 390, 844, 1, false],
      ["195x422 (the audit's 200% text)", 195, 422, 1, true],
      ['390x844 with a 2x system font', 390, 844, 2, true],
    ])('%s → notes scroll with the job: %p', (_l, w, h, scale, inline) => {
      windowAt(w as number, h as number, scale as number);
      mockProfile.loading = false;
      const { getByTestId, getByText } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
      expect(within(getByTestId('detail-offer-notes') as never, 'detail-scroll')).toBe(inline);
      // The offer button is never inside the scroll.
      expect(within(getByText('Offer to do this job') as never, 'detail-scroll')).toBe(false);
      expect(within(getByText('Offer to do this job') as never, 'detail-offer-notes')).toBe(false);
    });
  });

  it('the poster viewing their own job sees the reward, no take-home, and no way to offer', () => {
    mockProfile.loading = false;
    const { queryByTestId, getByText, queryByText } = render(
      <BountyDetailModal bounty={detail({ user_id: 'helper-1' })} onClose={jest.fn()} />
    );
    expect(queryByTestId('detail-take-home-toggle')).toBeNull();
    expect(queryByTestId('detail-offer-notes')).toBeNull();
    expect(getByText('$30')).toBeTruthy();
    expect(queryByText('Offer to do this job')).toBeNull();
    expect(getByText('Go to your job')).toBeTruthy();
  });

  it('"We\'ll tell you either way" follows othersToldOnHire', () => {
    mockProfile.loading = false;
    const { queryByTestId, getByText } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    fireEvent.press(getByText('Offer to do this job'));
    if (FOCUS_POLICY.othersToldOnHire) {
      expect(queryByTestId('offer-told-either-way')?.props.children).toBe(
        "We'll tell you either way, as soon as Lee decides."
      );
    } else {
      expect(queryByTestId('offer-told-either-way')).toBeNull();
    }
  });

  it('nothing on the offer area uses jargon', () => {
    mockProfile.loading = false;
    const { toJSON, getByText, getByTestId } = render(<BountyDetailModal bounty={detail()} onClose={jest.fn()} />);
    fireEvent.press(getByTestId('detail-take-home-toggle'));
    fireEvent.press(getByText('Offer to do this job'));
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
        netEarnings={32.2}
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

  it('$35: Pays $35.00 / Bounty\'s fee (8%) −$2.80 / You get $32.20, then how it reaches them', () => {
    const { getByText, getByTestId, queryByTestId } = sheet(true);
    expect(getByText('$35.00')).toBeTruthy();
    expect(getByText("Bounty's fee (8%)")).toBeTruthy();
    expect(getByText('−\u2060$2.80')).toBeTruthy();
    expect(getByText('$32.20')).toBeTruthy();
    expect(getByTestId('offer-take-home-how-paid').props.children).toBe(
      "When Lee says the job is done, $32.20 goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank."
    );
    if (FOCUS_POLICY.othersToldOnHire) {
      expect(queryByTestId('offer-told-either-way')?.props.children).toBe(
        "We'll tell you either way, as soon as Lee decides."
      );
    } else {
      expect(queryByTestId('offer-told-either-way')).toBeNull();
    }
  });

  it('no wallet sentence when the release goes another way', () => {
    const { queryByTestId, getByText } = sheet(false);
    expect(getByText('$32.20')).toBeTruthy();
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
        netEarnings={32.2}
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

describe('public job page: the old earnings card is gone, its analytics are not', () => {
  const take = describeTakeHome({ amount: 35, posterName: 'Lee', releasesToWallet: true });

  it('"How payment works" tags the explainer hunter_earnings, then opens it: same event, properties and moment', () => {
    mockPush.mockClear();
    (analyticsService.trackEvent as jest.Mock).mockClear();
    const { getByText } = render(
      <TakeHomeBox takeHome={take} onHowItWorks={howPaymentWorks({ push: mockPush }, 'hunter_earnings')} testID="job-take-home" />
    );
    // Nothing is sent when the rows render (the old card sent nothing either).
    expect(analyticsService.trackEvent).not.toHaveBeenCalled();
    fireEvent.press(getByText('How payment works'));
    expect(mockPush).toHaveBeenCalledWith('/legal/how-it-works');
    // What app/legal/how-it-works.tsx does when it opens:
    trackTrustContentViewed('how_it_works', consumeTrustContentSurface());
    expect(analyticsService.trackEvent).toHaveBeenCalledWith('trust_content_viewed', {
      topic: 'how_it_works',
      surface: 'hunter_earnings',
    });
  });

  it('job detail and the offer sheet get no link, so nothing new reports as hunter_earnings', () => {
    const { queryByText } = render(<TakeHomeBox takeHome={take} testID="detail-take-home" />);
    expect(queryByText('How payment works')).toBeNull();
  });

  it('the public page renders the take-home with that tag, for anyone but the poster, and no longer the old card', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../app/bounty/[id]/public.tsx'), 'utf8');
    expect(src).not.toMatch(/<HunterEarningsCard|hunter-earnings-card/);
    expect(src).toMatch(/\{!isOwnBounty \? \(\s*<TakeHomeBox[\s\S]*?onHowItWorks=\{howPaymentWorks\(router, 'hunter_earnings'\)\}/);
    expect(fs.existsSync(path.join(__dirname, '../../components/ui/hunter-earnings-card.tsx'))).toBe(false);
  });
});
