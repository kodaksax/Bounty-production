import { render } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { PaymentMethodsModal } from '../../components/payment-methods-modal';
import { spacing } from '../../lib/themes/tokens';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

jest.mock('../../lib/stripe-context', () => ({
  useStripe: () => ({
    paymentMethods: [
      {
        id: 'pm_card',
        type: 'card',
        card: { brand: 'visa', last4: '4242', exp_month: 2, exp_year: 2029 },
      },
    ],
    isLoading: false,
    removePaymentMethod: jest.fn(),
    loadPaymentMethods: jest.fn().mockResolvedValue(undefined),
    error: null,
    clearError: jest.fn(),
  }),
}));

jest.mock('@expo/vector-icons/MaterialIcons', () => 'MaterialIcons');
jest.mock('../../components/ui/button', () => ({
  Button: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('../../components/add-card-modal', () => ({ AddCardModal: () => null }));
jest.mock('../../components/add-bank-account-modal', () => ({ AddBankAccountModal: () => null }));
jest.mock('../../components/ui/feedback-modal', () => ({ FeedbackModal: () => null }));

describe('PaymentMethodsModal', () => {
  it('keeps payment methods separated from the add-method control', () => {
    const { UNSAFE_getAllByType } = render(<PaymentMethodsModal isOpen onClose={jest.fn()} />);

    expect(
      UNSAFE_getAllByType(View).some(
        ({ props }) =>
          props.style?.paddingHorizontal === spacing.xl && props.style?.paddingTop === spacing.lg
      )
    ).toBe(true);
  });
});

describe('PaymentMethodsModal tabs', () => {
  /** Flatten a style prop (functions, arrays, falsy entries) into one object. */
  const flat = (style: any): Record<string, any> => {
    if (!style) return {};
    if (typeof style === 'function') return flat(style({ pressed: false }));
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flat));
    return style;
  };

  it('the Cards and Bank Accounts tabs are the taller, equal size (50pt)', () => {
    const { UNSAFE_getAllByProps } = render(<PaymentMethodsModal isOpen onClose={jest.fn()} />);
    const tabs = UNSAFE_getAllByProps({ accessibilityRole: 'tab' });
    const byLabel = (label: string) => tabs.find((t) => t.props.accessibilityLabel === label)!;
    expect(byLabel('Bank Accounts')).toBeTruthy();
    expect(byLabel('Cards')).toBeTruthy();
    const bank = flat(byLabel('Bank Accounts').props.style);
    const cards = flat(byLabel('Cards').props.style);
    expect(bank.minHeight).toBe(50);
    expect(bank.paddingVertical).toBe(13);
    expect(cards.minHeight).toBe(bank.minHeight);
  });
});
