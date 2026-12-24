/**
 * Step 1's "When do you need it?" chips, and Search's "Post this" opening on
 * the details field.
 *
 * Background: a returning poster typed "Take trash to dump" (18 letters) on
 * 2.1.4, couldn't get Next on (details need 20), and left. Twice.
 */
import { AccessibilityInfo } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';
import React, { useState } from 'react';

(AccessibilityInfo as unknown as { announceForAccessibility: jest.Mock }).announceForAccessibility =
  jest.fn();

const mockTrackEvent = jest.fn();
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
  },
}));

import { createComposerTelemetry } from '../../app/screens/CreateBounty/composerTelemetry';
import { StepTask } from '../../app/screens/CreateBounty/quick/StepTask';

const DETAIL_LABEL = 'What exactly, and when?';
const TITLE = 'Take trash to dump';

const eventsNamed = (name: string) =>
  mockTrackEvent.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);

/** Host refs are null under the test renderer; record focus and selection. */
function nodeRecorder() {
  const focused: string[] = [];
  const selections: [number, number][] = [];
  const createNodeMock = (element: React.ReactElement) => ({
    focus: () => focused.push((element.props as { accessibilityLabel?: string }).accessibilityLabel ?? ''),
    scrollTo: () => {},
    setSelection: (start: number, end: number) => selections.push([start, end]),
  });
  return { focused, selections, createNodeMock };
}

interface HarnessProps {
  initial?: Record<string, unknown>;
  focusDetailOnOpen?: boolean;
  onFieldFocus?: jest.Mock;
  onFocusDetailOnOpenDone?: jest.Mock;
}

let latestDraft: any = null;

function Harness({ initial = {}, focusDetailOnOpen, onFieldFocus, onFocusDetailOnOpenDone }: HarnessProps) {
  const [draft, setDraft] = useState({
    title: '',
    description: '',
    amount: 0,
    isForHonor: false,
    category: 'other',
    workType: 'in_person',
    ...initial,
  } as any);
  latestDraft = draft;
  const [telemetry] = useState(() => createComposerTelemetry());
  return (
    <StepTask
      draft={draft}
      onUpdate={(patch) => setDraft((d: any) => ({ ...d, ...patch }))}
      onNext={jest.fn()}
      onFieldFocus={onFieldFocus}
      telemetry={telemetry}
      focusDetailOnOpen={focusDetailOnOpen}
      onFocusDetailOnOpenDone={onFocusDetailOnOpenDone}
      step={1}
      totalSteps={3}
    />
  );
}

function renderStep(props: HarnessProps = {}) {
  const recorder = nodeRecorder();
  const utils = render(<Harness {...props} />, { createNodeMock: recorder.createNodeMock });
  return { ...utils, ...recorder };
}

const nextDisabled = (getByLabelText: (l: string) => any) =>
  getByLabelText('Next').props.accessibilityState.disabled;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  latestDraft = null;
});

afterEach(() => {
  jest.useRealTimers();
});

// 2026-12-16: a poster tapped "Any day this week" before writing a title, which
// wrote "Any day this week." (18 letters) as the details, then typed her job
// into the title box. The details stayed at 18, so Next stayed off under the
// old 20-letter floor however much she typed. 10 letters lets it through.
describe('a time chip tapped before the title', () => {
  it('"Any day this week" first, then a typed title: Next turns on', () => {
    const { getByLabelText, getByTestId } = renderStep();
    fireEvent.press(getByTestId('step-task-when-this_week'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Any day this week.');

    fireEvent.changeText(getByLabelText('What do you need done?'), 'Take my trash to the curb');

    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Take my trash to the curb, any day this week.');
    expect(nextDisabled(getByLabelText)).toBe(false);
  });

  it('"Today" first, then a typed title: the details follow the title and Next turns on', () => {
    const { getByLabelText, getByTestId } = renderStep();
    fireEvent.press(getByTestId('step-task-when-today'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Today.');
    expect(nextDisabled(getByLabelText)).toBe(true);

    fireEvent.changeText(getByLabelText('What do you need done?'), 'Take my trash out');

    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Take my trash out, today.');
    expect(latestDraft.whenChipId).toBe('today');
    expect(nextDisabled(getByLabelText)).toBe(false);
  });

  it('details the poster edited after the chip stay as written when the title changes', () => {
    const { getByLabelText, getByTestId } = renderStep();
    fireEvent.press(getByTestId('step-task-when-today'));
    fireEvent.changeText(getByLabelText(DETAIL_LABEL), 'Today. Two bags by the door');
    fireEvent.changeText(getByLabelText('What do you need done?'), 'Take my trash out');
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Today. Two bags by the door');
  });
});

describe('"When do you need it?" chips', () => {
  it('"Take trash to dump" + Tomorrow writes the sentence, with the caret at the end of it', () => {
    const { getByLabelText, getByTestId, focused, selections } = renderStep({ initial: { title: TITLE } });
    // Four words of title: Next is already on; the chip answers "when".
    expect(nextDisabled(getByLabelText)).toBe(false);

    fireEvent.press(getByTestId('step-task-when-tomorrow'));
    act(() => {
      jest.runOnlyPendingTimers();
    });

    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Take trash to dump, tomorrow.');
    expect(latestDraft.whenChipId).toBe('tomorrow');
    expect(nextDisabled(getByLabelText)).toBe(false);
    expect(focused).toContain(DETAIL_LABEL);
    expect(selections).toEqual([[29, 29]]);
    expect(getByTestId('step-task-when-tomorrow').props.accessibilityState).toEqual({ selected: true });
  });

  it('a second chip replaces the time rather than adding another', () => {
    const { getByLabelText, getByTestId } = renderStep({ initial: { title: TITLE } });
    fireEvent.press(getByTestId('step-task-when-tomorrow'));
    fireEvent.press(getByTestId('step-task-when-today'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Take trash to dump, today.');
    expect(getByTestId('step-task-when-today').props.accessibilityState).toEqual({ selected: true });
    expect(getByTestId('step-task-when-tomorrow').props.accessibilityState).toEqual({ selected: false });
  });

  it("\"I'll say a time\" focuses the details and writes nothing", () => {
    const { getByLabelText, getByTestId, focused } = renderStep({
      initial: { title: TITLE, description: 'Two bags' },
    });
    fireEvent.press(getByTestId('step-task-when-say_time'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Two bags');
    expect(latestDraft.whenChipId).toBeUndefined();
    expect(focused).toEqual([DETAIL_LABEL]);
  });

  it("a chip's words don't make up the 3: two words plus a time still block Next", () => {
    const { getByLabelText, getByTestId } = renderStep({ initial: { title: 'Trash', description: 'a' } });
    expect(nextDisabled(getByLabelText)).toBe(true);
    fireEvent.press(getByTestId('step-task-when-today'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('a, today.');
    expect(nextDisabled(getByLabelText)).toBe(true);
    expect(getByTestId('step-task-hint')).toHaveTextContent('1 more word');
  });

  it('reports the chip and the details length, never the text', () => {
    const { getByTestId } = renderStep({ initial: { title: TITLE } });
    fireEvent.press(getByTestId('step-task-when-tomorrow'));
    fireEvent.press(getByTestId('step-task-when-say_time'));
    const events = eventsNamed('post_when_chip_tapped');
    expect(events).toEqual([
      { surface: 'create_flow', chip: 'tomorrow', result: 'set', details_length_after: 29, composer_screen: 'composer_task' },
      { surface: 'create_flow', chip: 'say_time', result: 'typing', details_length_after: 0, composer_screen: 'composer_task' },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/trash/i);
  });
});

// 2026-12-23: a first poster tapped "This weekend" three times. The taps after
// the first did nothing visible, and nothing on screen said a date was set.
describe('the time a chip set', () => {
  beforeEach(() => jest.setSystemTime(new Date('2026-12-23T12:00:00')));

  it('is said in words, with the date', () => {
    const { getByTestId, queryByTestId } = renderStep({ initial: { title: TITLE } });
    expect(queryByTestId('step-task-when-set')).toBeNull();
    fireEvent.press(getByTestId('step-task-when-this_weekend'));
    expect(getByTestId('step-task-when-set')).toHaveTextContent(/Set for Sat, Dec 26 – Sun, Dec 27/);
    fireEvent.press(getByTestId('step-task-when-tomorrow'));
    expect(getByTestId('step-task-when-set')).toHaveTextContent(/Set for Thu, Dec 24/);
  });

  it('stays as it is when the same chip is tapped again', () => {
    const { getByLabelText, getByTestId } = renderStep({ initial: { title: TITLE } });
    const chip = () => getByTestId('step-task-when-this_weekend');
    fireEvent.press(chip());
    fireEvent.press(chip());
    fireEvent.press(chip());
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Take trash to dump, this weekend.');
    expect(chip().props.accessibilityState).toEqual({ selected: true });
    expect(eventsNamed('post_when_chip_tapped').map((e) => e.result)).toEqual(['set', 'already_set', 'already_set']);
  });

  it('can be removed, which clears the chip, its words and the line', () => {
    const { getByLabelText, getByTestId, queryByTestId } = renderStep({
      initial: { title: TITLE, description: 'Two bags by the door.' },
    });
    fireEvent.press(getByTestId('step-task-when-today'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Two bags by the door. Today.');
    fireEvent.press(getByTestId('step-task-when-remove'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Two bags by the door.');
    expect(getByTestId('step-task-when-today').props.accessibilityState).toEqual({ selected: false });
    expect(queryByTestId('step-task-when-set')).toBeNull();
    expect(eventsNamed('post_when_removed')).toEqual([
      { surface: 'create_flow', chip: 'today', details_length_after: 21, composer_screen: 'composer_task' },
    ]);
  });

  it('is taken back by "I\'ll say a time", so two times never stand together', () => {
    const { getByLabelText, getByTestId, queryByTestId } = renderStep({ initial: { title: TITLE, description: 'Two bags.' } });
    fireEvent.press(getByTestId('step-task-when-today'));
    fireEvent.press(getByTestId('step-task-when-say_time'));
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Two bags.');
    expect(queryByTestId('step-task-when-set')).toBeNull();
  });
});

describe('a template over details written for another job', () => {
  it('says to check them, until the title changes again', () => {
    const { getByLabelText, getByTestId, getByText, queryByText } = renderStep({
      initial: { title: 'Walk my two dogs', description: 'Both are friendly' },
    });
    fireEvent.press(getByLabelText('Paint a room, suggested $120'));
    fireEvent.press(getByTestId('template-replace-confirm'));
    expect(latestDraft).toMatchObject({ title: 'Paint a room', description: 'Both are friendly' });
    expect(getByText('Check your details still fit this job')).toBeTruthy();
    fireEvent.changeText(getByLabelText('What do you need done?'), 'Paint two rooms');
    expect(queryByText('Check your details still fit this job')).toBeNull();
  });
});

describe('focusDetailOnOpen (Search → "Post this")', () => {
  it('focuses the details once, and does not report it as the poster’s first interaction', () => {
    const onFieldFocus = jest.fn();
    const onFocusDetailOnOpenDone = jest.fn();
    const { getByLabelText, getByTestId, focused } = renderStep({
      initial: { title: TITLE },
      focusDetailOnOpen: true,
      onFieldFocus,
      onFocusDetailOnOpenDone,
    });
    act(() => {
      jest.runAllTimers();
    });
    expect(focused).toEqual([DETAIL_LABEL]);
    expect(onFocusDetailOnOpenDone).toHaveBeenCalledTimes(1);

    // The input's own onFocus, as the focus lands.
    fireEvent(getByLabelText(DETAIL_LABEL), 'focus');
    expect(onFieldFocus).not.toHaveBeenCalled();
    // Chips sit with the details, so they are on screen with the keyboard.
    expect(getByTestId('step-task-pinned-footer')).toBeTruthy();
    expect(getByTestId('step-task-when-chips')).toBeTruthy();

    // A later focus is the poster's.
    fireEvent(getByLabelText(DETAIL_LABEL), 'blur');
    act(() => {
      jest.runAllTimers();
    });
    fireEvent(getByLabelText(DETAIL_LABEL), 'focus');
    expect(onFieldFocus).toHaveBeenCalledWith('description');
  });

  it('does nothing when not asked', () => {
    const { focused } = renderStep({ initial: { title: TITLE } });
    act(() => {
      jest.runAllTimers();
    });
    expect(focused).toEqual([]);
  });
});
