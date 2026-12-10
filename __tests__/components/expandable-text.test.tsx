import { fireEvent, render } from '@testing-library/react-native';
import { ExpandableText } from '../../components/ui/expandable-text';

it('shows a short note whole, with no toggle', () => {
  const { getByTestId, queryByTestId } = render(<ExpandableText text="I can do it Saturday." testID="note" />);
  expect(getByTestId('note').props.numberOfLines).toBeUndefined();
  expect(queryByTestId('note-toggle')).toBeNull();
});

it('collapses a long note and opens it fully on "Read more"', () => {
  const long = 'I have moved furniture for 6 years. '.repeat(25);
  const { getByTestId, getByText } = render(<ExpandableText text={long} numberOfLines={6} testID="note" />);
  expect(getByTestId('note').props.numberOfLines).toBe(6);
  expect(getByTestId('note').props.children).toBe(long);
  fireEvent.press(getByText('Read more'));
  expect(getByTestId('note').props.numberOfLines).toBeUndefined();
  fireEvent.press(getByText('Show less'));
  expect(getByTestId('note').props.numberOfLines).toBe(6);
});

it('treats many short lines as long too', () => {
  const { getByTestId } = render(<ExpandableText text={'a\nb\nc\nd\ne\nf\ng'} numberOfLines={6} testID="note" />);
  expect(getByTestId('note-toggle')).toBeTruthy();
});
