/**
 * Add card never "succeeds" without Stripe (PAY-07).
 *
 * When the secure SetupIntent form can't be opened, the modal used to drop
 * to a raw card-number form whose save made up a payment method id and said
 * "Payment method added successfully!" while nothing reached Stripe. It now
 * shows what went wrong with "Try again", and outside development offers no
 * raw form at all when the native SDK is missing.
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

const mockCreateSetupIntent = jest.fn();
let mockSdkAvailable = true;

jest.mock('../../lib/services/stripe-service', () => ({
  stripeService: {
    initialize: jest.fn().mockResolvedValue(undefined),
    isSDKAvailable: () => mockSdkAvailable,
    createSetupIntent: (...a: unknown[]) => mockCreateSetupIntent(...a),
    parseStripeError: (e: any) => e?.message ?? 'Something went wrong with the payment. Please try again.',
    getPublishableKeyMode: () => 'test',
    validateCardNumber: () => true,
  },
}));
jest.mock('../../lib/stripe-context', () => ({
  useStripe: () => ({
    createPaymentMethod: jest.fn(),
    loadPaymentMethods: jest.fn().mockResolvedValue(undefined),
    error: null,
  }),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({
    session: { access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    isAuthStale: false,
    attemptRefresh: jest.fn(),
    isLoading: false,
  }),
}));
jest.mock('../../lib/supabase', () => ({
  supabase: { auth: { refreshSession: jest.fn().mockResolvedValue({ data: { session: null } }) } },
}));
jest.mock('../../components/payment-element-wrapper', () => ({ __esModule: true, default: () => null }));
jest.mock('../../components/ui/feedback-modal', () => ({ FeedbackModal: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AddCardModal } = require('../../components/add-card-modal');

beforeEach(() => {
  jest.clearAllMocks();
  mockSdkAvailable = true;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  (global as any).__DEV__ = true;
});

test('a SetupIntent failure shows an error with Try again, not a raw card form', async () => {
  mockCreateSetupIntent
    .mockRejectedValueOnce(new Error('Edge Function returned a non-2xx status code'))
    .mockReturnValueOnce(new Promise(() => {}));

  const { getByText, queryByText, queryByLabelText } = render(<AddCardModal embedded onBack={jest.fn()} />);

  await waitFor(() =>
    expect(getByText("We couldn't open the secure card form. Please try again.")).toBeTruthy()
  );
  expect(queryByLabelText('Save card')).toBeNull();
  expect(queryByText('Card Number')).toBeNull();
  // Raw server text is not shown.
  expect(queryByText(/non-2xx/)).toBeNull();

  fireEvent.press(getByText('Try again'));
  await waitFor(() => expect(mockCreateSetupIntent).toHaveBeenCalledTimes(2));
});

test('outside development, no SDK means no card form that pretends to save', async () => {
  (global as any).__DEV__ = false;
  mockSdkAvailable = false;

  const { getByText, queryByLabelText } = render(<AddCardModal embedded onBack={jest.fn()} />);

  await waitFor(() =>
    expect(getByText("Adding a card isn't available on this device right now. Nothing was saved.")).toBeTruthy()
  );
  expect(queryByLabelText('Save card')).toBeNull();
  expect(mockCreateSetupIntent).not.toHaveBeenCalled();
});

test('embedded status content does not depend on the sheet having a height', async () => {
  // The payment methods sheet only sets min/max height, where a `flex: 1`
  // message box collapses to nothing and the sheet looks blank.
  mockCreateSetupIntent.mockRejectedValueOnce(new Error('nope'));
  const { getByText } = render(<AddCardModal embedded onBack={jest.fn()} />);

  let box: any = await waitFor(() =>
    getByText("We couldn't open the secure card form. Please try again.")
  );
  while (box && box.props.accessibilityRole !== 'alert') box = box.parent;
  expect(box).toBeTruthy();
  expect(StyleSheet.flatten(box.props.style).flex).toBeUndefined();
});
