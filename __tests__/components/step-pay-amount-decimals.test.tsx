/**
 * Regression coverage for the reported "Price field removes the decimal point"
 * bug (#1302) on the amount step of the quick Post-a-Bounty flow
 * (app/screens/CreateBounty/quick/StepPay.tsx).
 *
 * The field rendered `String(draft.amount)` and stripped every non-digit on
 * each keystroke, so tapping the decimal point removed it immediately and a
 * bounty could not be priced in cents ($12.50).
 */

import React, { useState } from 'react';
import { fireEvent, render } from '@testing-library/react-native';

jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: jest.fn(),
  },
}));

jest.mock('../../lib/wallet-context', () => ({
  useWallet: jest.fn(() => ({ balance: 0 })),
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock('../../hooks/usePostingPolicy', () => {
  const policy = { honorPostsEnabled: false, minimumAmount: 1 };
  return { __esModule: true, default: () => policy, usePostingPolicy: () => policy };
});

jest.mock('../../hooks/usePostingCardGate', () => ({
  usePostingCardGate: () => ({
    cardStepExpected: false,
    checking: false,
    showCardSheet: false,
    dismissed: false,
    onCardSheetClose: () => {},
    requestPublish: (payment: unknown, proceed: (p: unknown) => void) => proceed(payment),
  }),
}));

jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));

import { StepPay } from '../../app/screens/CreateBounty/quick/StepPay';

function makeDraft(overrides: { amount?: number; isForHonor?: boolean } = {}) {
  return {
    title: 'Test bounty',
    description: '',
    amount: 0,
    isForHonor: false,
    category: 'errands',
    workType: 'in_person',
    ...overrides,
  } as any;
}

/** Wires StepPay to a real parent draft, like CreateBountyFlow does. */
function Harness({
  initialAmount = 0,
  onNext = jest.fn(),
}: {
  initialAmount?: number;
  onNext?: jest.Mock;
}) {
  const [draft, setDraft] = useState(makeDraft({ amount: initialAmount }));
  const onUpdate = (data: Partial<ReturnType<typeof makeDraft>>) =>
    setDraft((prev: ReturnType<typeof makeDraft>) => ({ ...prev, ...data }));
  return (
    <StepPay
      draft={draft}
      onUpdate={onUpdate}
      onNext={onNext}
      onBack={jest.fn()}
      step={2}
      totalSteps={2}
      ctaLabel="Post Bounty"
    />
  );
}

describe('StepPay amount field — cents allowed', () => {
  it('keeps the decimal point while the poster types 12.50', () => {
    const { getByLabelText } = render(<Harness />);

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.5');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.5');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.50');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.50');
  });

  it('accepts 12.50, 0.50 and 20 as amounts', () => {
    const onNext = jest.fn();
    const { getByLabelText } = render(<Harness onNext={onNext} />);
    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.50');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.50');
    fireEvent.press(getByLabelText('Post Bounty'));
    expect(onNext).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 12.5 }));

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '0.50');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('0.50');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '20');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('20');
  });

  it('limits input to two decimal places', () => {
    const onNext = jest.fn();
    const { getByLabelText } = render(<Harness onNext={onNext} />);

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.3456');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.34');

    fireEvent.press(getByLabelText('Post Bounty'));
    expect(onNext).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 12.34 }));
  });

  it('rejects letters, negative numbers and multiple decimal points', () => {
    const { getByLabelText } = render(<Harness />);
    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '-5');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('5');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '1a2');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12');

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '1.2.3');
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('1.23');
  });

  it('shows the saved cent amount when the bounty is reopened', () => {
    const { getByLabelText } = render(<Harness initialAmount={12.5} />);
    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('12.50');
  });

  it('still lets a preset replace the typed amount', () => {
    const { getByLabelText } = render(<Harness />);

    fireEvent.changeText(getByLabelText('Bounty amount in dollars'), '12.50');
    fireEvent.press(getByLabelText('Pay $20'));

    expect(getByLabelText('Bounty amount in dollars').props.value).toBe('20');
  });
});
