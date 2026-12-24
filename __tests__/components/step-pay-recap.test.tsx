/**
 * What "Post Bounty" is about to publish, on the same screen as the button.
 * On 2026-12-23 a first poster published a title a template had put there and
 * saw it for the first time on the live bounty.
 */
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ balance: 0 }) }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('../../hooks/usePostingPolicy', () => {
  const policy = { honorPostsEnabled: true, minimumAmount: 1 };
  return { __esModule: true, default: () => policy, usePostingPolicy: () => policy };
});
jest.mock('../../hooks/usePostingCardGate', () => ({
  usePostingCardGate: () => ({ cardStepExpected: false, checking: false, showCardSheet: false, dismissed: false, onCardSheetClose: () => {}, requestPublish: jest.fn() }),
}));
jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));

import { StepPay } from '../../app/screens/CreateBounty/quick/StepPay';

const draft: any = {
  title: 'Hold my spot at the show',
  description: 'Doors at 6, I land at 7',
  amount: 25,
  isForHonor: false,
  category: 'other',
  workType: 'in_person',
};

const show = (over: Record<string, unknown> = {}) =>
  render(<StepPay draft={draft} onUpdate={jest.fn()} onNext={jest.fn()} step={3} totalSteps={3} ctaLabel="Post Bounty" {...over} />);

it('shows the title and details that will be posted, with a way back', () => {
  const onEditTask = jest.fn();
  const view = show({ onEditTask });
  expect(view.getByTestId('step-pay-task-summary')).toHaveTextContent(/Hold my spot at the show/);
  expect(view.getByText('Doors at 6, I land at 7')).toBeTruthy();
  fireEvent.press(view.getByTestId('step-pay-edit-task'));
  expect(onEditTask).toHaveBeenCalledTimes(1);
});

it('cannot be edited while it is being posted', () => {
  const view = show({ onEditTask: jest.fn(), isSubmitting: true });
  expect(view.getByTestId('step-pay-edit-task').props.accessibilityState).toEqual({ disabled: true });
});
