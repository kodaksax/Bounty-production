/** The composer's calendar: a cancelled Android dialog must not date the job today. */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Platform } from 'react-native';
import { StepWhen } from '../../app/screens/CreateBounty/quick/StepWhen';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

let mockPickerProps: any = null;
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: any) => {
    mockPickerProps = props;
    return null;
  },
}));

const realOS = Platform.OS;
afterEach(() => {
  Platform.OS = realOS;
});

it('ignores a cancelled calendar and keeps a chosen day', () => {
  Platform.OS = 'android';
  const onUpdate = jest.fn();
  render(<StepWhen draft={{} as any} onUpdate={onUpdate} onNext={jest.fn()} onBack={jest.fn()} step={3} totalSteps={3} />);

  fireEvent.press(screen.getByLabelText('Pick a date'));
  act(() => mockPickerProps.onChange({ type: 'dismissed' }, new Date()));
  expect(onUpdate).not.toHaveBeenCalled();

  fireEvent.press(screen.getByLabelText('Pick a date'));
  const day = new Date(Date.now() + 3 * 86_400_000);
  act(() => mockPickerProps.onChange({ type: 'set' }, day));
  expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ scheduleType: 'scheduled', startDate: day.toISOString() }));
});
