/**
 * #1317: reposting a finished job offers to tell the helper who did it.
 * On unless the poster turns it off; absent on every other post.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';

jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: jest.fn(() => ({ balance: 0 })) }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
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
    requestPublish: jest.fn(),
  }),
}));
jest.mock('../../components/payment-methods-modal', () => ({ PaymentMethodsModal: () => null }));

// The shared react-native mock (jest.setup.js) has no Switch.
const rn = require('react-native');
rn.Switch = rn.Switch ?? 'Switch';

import { StepPay } from '../../app/screens/CreateBounty/quick/StepPay';

const LABEL = 'Tell Ada about this job';

function renderStep(overrides: Record<string, unknown>) {
  const onUpdate = jest.fn();
  const draft: any = { title: 'Paint my fence', description: '', amount: 60, isForHonor: false, workType: 'in_person', ...overrides };
  render(<StepPay draft={draft} onUpdate={onUpdate} onNext={jest.fn()} onBack={jest.fn()} step={3} totalSteps={3} />);
  return onUpdate;
}

describe('StepPay: tell a past helper', () => {
  it('is on by default for a repost, and can be turned off', () => {
    const onUpdate = renderStep({ pastHelper: { id: 'helper-1', name: 'Ada' } });
    const toggle = screen.getByLabelText(LABEL);
    expect(toggle.props.value).toBe(true);
    fireEvent(toggle, 'valueChange', false);
    expect(onUpdate).toHaveBeenCalledWith({ tellPastHelper: false });
  });

  it('stays off when the poster comes back to the step', () => {
    renderStep({ pastHelper: { id: 'helper-1', name: 'Ada' }, tellPastHelper: false });
    expect(screen.getByLabelText(LABEL).props.value).toBe(false);
  });

  it('is not there for any other post', () => {
    renderStep({});
    expect(screen.queryByText(/about this job/)).toBeNull();
  });
});
