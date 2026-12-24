/**
 * SBA-10 (1): after publishing, the poster is told how this goes — when
 * applications arrive, that they choose, when they pay, and that unanswered
 * applications close on their own. The window comes from
 * posting_policy_config.request_expiry_hours, the value
 * fn_expire_bounty_requests uses.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockTheme: any = lightTheme;
jest.mock('../../lib/themes/AppThemeContext', () => ({
  useAppThemeContext: () => ({ theme: mockTheme }),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const mockMaybeSingle = jest.fn();
jest.mock('lib/supabase', () => ({
  supabase: {
    from: jest.fn(() => ({
      select: jest.fn(() => ({ maybeSingle: mockMaybeSingle })),
    })),
  },
}));

import { __resetRequestExpiryPolicyCache } from '../../hooks/useRequestExpiryPolicy';
import { StepPostPublish } from '../../app/screens/CreateBounty/quick/StepPostPublish';

const baseDraft: any = {
  title: 'Assemble a bookshelf',
  description: 'Flat-pack, two shelves, tools provided.',
  amount: 40,
  isForHonor: false,
  category: 'handyman',
  workType: 'in_person',
  location: 'Austin, TX',
  scheduleType: 'asap',
  attachments: [],
};

function renderStep(overrides: Record<string, unknown> = {}, funded?: boolean) {
  return render(
    <StepPostPublish
      draft={{ ...baseDraft, ...overrides }}
      onAddDetail={jest.fn()}
      onManage={jest.fn()}
      funded={funded}
      step={4}
      totalSteps={4}
    />
  );
}

/** Merges a style prop (object or nested arrays) the way React Native does. */
function flat(style: any): Record<string, any> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flat));
  return style || {};
}

function card() {
  return within(screen.getByTestId('post-publish-what-next'));
}

beforeEach(() => {
  __resetRequestExpiryPolicyCache();
  mockTheme = lightTheme;
  mockMaybeSingle.mockResolvedValue({
    data: { request_expiry_hours: 72, request_interacted_expiry_hours: 168 },
    error: null,
  });
});

describe('StepPostPublish — What happens next', () => {
  it('covers arrival, choosing, pay-at-hire, and the 3-day close', async () => {
    renderStep();
    expect(screen.getByText('What happens next')).toBeTruthy();
    // About a third of bounties hear from someone within six hours, and some
    // never do: no promise of speed.
    expect(card().getByText(/It can take a day or more/)).toBeTruthy();
    expect(card().queryByText(/usually apply|few hours/)).toBeNull();
    expect(card().getByText(/You choose who to hire\. You'll see each person's ratings and whether their ID was checked/)).toBeTruthy();
    // Same promise StepPay made: charged at hire, held, released on approval.
    expect(
      card().getByText(
        "You're only charged when you hire. $40 is held then, and released when you approve the work. If you don't hire anyone, you pay nothing."
      )
    ).toBeTruthy();
    expect(
      card().getByText("If you don't answer an application within 3 days, it closes automatically.")
    ).toBeTruthy();
  });

  // "Notified" is said only with the server's own delivery count.
  it.each([
    [21, "We've told 21 hunters nearby."],
    [1, "We've told 1 hunter nearby."],
  ])('says %s were told when the server confirms it', (n, line) => {
    render(
      <StepPostPublish draft={baseDraft} onAddDetail={jest.fn()} onManage={jest.fn()} huntersNotified={n} step={4} totalSteps={4} />
    );
    expect(card().getByText(new RegExp(line.replace('.', '\\.')))).toBeTruthy();
  });

  it.each([[null], [0], [undefined]])('claims nobody was told when the count is %s', (n) => {
    render(
      <StepPostPublish draft={baseDraft} onAddDetail={jest.fn()} onManage={jest.fn()} huntersNotified={n as any} step={4} totalSteps={4} />
    );
    expect(card().getByText(/Hunters can apply now/)).toBeTruthy();
    expect(card().queryByText(/told|notified/i)).toBeNull();
  });

  it('does not call them nearby for an online job', () => {
    render(
      <StepPostPublish
        draft={{ ...baseDraft, workType: 'online' }}
        onAddDetail={jest.fn()}
        onManage={jest.fn()}
        huntersNotified={3}
        step={4}
        totalSteps={4}
      />
    );
    expect(card().getByText(/We've told 3 hunters about it\./)).toBeTruthy();
  });

  it('takes the window from posting_policy_config', async () => {
    mockMaybeSingle.mockResolvedValue({
      data: { request_expiry_hours: 48, request_interacted_expiry_hours: 168 },
      error: null,
    });
    renderStep();
    await waitFor(() =>
      expect(card().getByText(/within 2 days, it closes automatically/)).toBeTruthy()
    );
  });

  it('falls back to the server default when the policy cannot be read', async () => {
    mockMaybeSingle.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    renderStep();
    await waitFor(() => expect(mockMaybeSingle).toHaveBeenCalled());
    expect(card().getByText(/within 3 days, it closes automatically/)).toBeTruthy();
  });

  it('does not claim pay-at-hire for a bounty charged at publish', () => {
    renderStep({}, true);
    expect(card().queryByText(/only charged when you hire/)).toBeNull();
    expect(card().getByText(/Your \$40 is already held/)).toBeTruthy();
  });

  it('says no payment is involved for a for-honor bounty', () => {
    renderStep({ isForHonor: true, amount: 0 });
    expect(card().getByText('This is a for-honor bounty, so no payment is involved.')).toBeTruthy();
    expect(card().queryByText(/charged/)).toBeNull();
  });

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ])('uses %s theme tokens for the card text and surface', (_name, theme) => {
    mockTheme = theme;
    renderStep();
    const text = flat(card().getByText(/You choose who to hire/).props.style);
    expect(text.color).toBe(theme.text);
    const surface = flat(screen.getByTestId('post-publish-what-next').props.style);
    expect(surface.backgroundColor).toBe(theme.surface);
  });
});

describe('StepPostPublish — How did you hear about Bounty?', () => {
  const renderWith = (status?: 'checking' | 'ask' | 'answered' | 'skipped' | 'not_needed') => {
    const answer = jest.fn();
    const skip = jest.fn();
    render(
      <StepPostPublish
        draft={baseDraft}
        onAddDetail={jest.fn()}
        onManage={jest.fn()}
        acquisitionQuestion={status && { status, answer, skip }}
        step={3}
        totalSteps={3}
      />
    );
    return { answer, skip };
  };

  it.each([undefined, 'checking', 'skipped', 'not_needed'] as const)('is absent when %s', status => {
    renderWith(status);
    expect(screen.queryByText('How did you hear about Bounty?')).toBeNull();
    expect(screen.queryByText('Thanks for telling us.')).toBeNull();
  });

  it('answers or skips in one tap', () => {
    const { answer, skip } = renderWith('ask');
    fireEvent.press(screen.getByLabelText('Nextdoor'));
    expect(answer).toHaveBeenCalledWith('nextdoor');
    fireEvent.press(screen.getByLabelText('Skip this question'));
    expect(skip).toHaveBeenCalledTimes(1);
  });

  it('is replaced by a thank-you once answered', () => {
    renderWith('answered');
    expect(screen.queryByText('How did you hear about Bounty?')).toBeNull();
    expect(screen.getByText('Thanks for telling us.')).toBeTruthy();
  });
});

describe('managing the posted bounty from the Post tab', () => {
  it('says by itself that the bounty is live and where to find it, not as another step', () => {
    renderStep();
    expect(screen.getByText('Your bounty is live.')).toBeTruthy();
    expect(screen.getByText(/You'll see who applies in My Jobs/)).toBeTruthy();
    expect(screen.queryByText('4/4')).toBeNull();
    expect(screen.queryByText('Continue')).toBeNull();
  });

  it('says Edit beside what is there and Add beside what is missing', () => {
    renderStep({ scheduleType: undefined });
    expect(screen.getByLabelText('Edit Location')).toBeTruthy();
    expect(screen.getByLabelText('Edit Photos & details')).toBeTruthy();
    expect(screen.getByLabelText('Add Date')).toBeTruthy();
  });

  it('offers its page and a new post', () => {
    const onManage = jest.fn();
    const onPostAnother = jest.fn();
    render(
      <StepPostPublish draft={baseDraft} onAddDetail={jest.fn()} onManage={onManage} onPostAnother={onPostAnother} step={3} totalSteps={3} />
    );
    fireEvent.press(screen.getByText('View my bounty'));
    fireEvent.press(screen.getByText('Post another bounty'));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPostAnother).toHaveBeenCalledTimes(1);
  });

  it('stops offering edits once someone has applied', () => {
    render(
      <StepPostPublish draft={baseDraft} onAddDetail={jest.fn()} onManage={jest.fn()} hasApplicants step={3} totalSteps={3} />
    );
    expect(screen.queryByText('Add')).toBeNull();
    expect(screen.queryByText('Edit')).toBeNull();
    expect(screen.getByText('See who applied')).toBeTruthy();
    expect(screen.getByText('Someone applied to your bounty.')).toBeTruthy();
  });
});
