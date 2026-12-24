import { AccessibilityInfo } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React, { useState } from 'react';
import { StepTask } from '../../app/screens/CreateBounty/quick/StepTask';
import { UNEDITED_EXAMPLE_ERROR } from '../../app/screens/CreateBounty/quick/taskDetails';
import { TASK_TEMPLATES } from '../../app/screens/CreateBounty/quick/taskTemplates';
import { CONTACT_INFO_ERROR } from '../../lib/utils/bounty-validation';

// The RN jest preset's AccessibilityInfo mock omits announceForAccessibility,
// which InfoTooltip calls when it opens.
(AccessibilityInfo as unknown as { announceForAccessibility: jest.Mock }).announceForAccessibility =
  jest.fn();

const mockTrackEvent = jest.fn();
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
  },
}));

// composer-template-details, default ON.
let mockTemplateDetailsOn = true;
jest.mock('../../lib/experiments/composer-template-details', () => ({
  useComposerTemplateDetails: () => mockTemplateDetailsOn,
}));

const DETAIL_LABEL = 'What exactly, and when?';
const TWENTY = 'One 30-minute walk!!';

function renderStep(
  draftOverrides: Record<string, unknown> = {},
  options: { createNodeMock?: (element: any) => unknown } = {}
) {
  const onUpdate = jest.fn();
  const onNext = jest.fn();
  const onFieldFocus = jest.fn();
  const draft = {
    title: '',
    description: '',
    amount: 0,
    isForHonor: false,
    category: 'other',
    workType: 'in_person',
    ...draftOverrides,
  } as any;
  const utils = render(
    <StepTask
      draft={draft}
      onUpdate={onUpdate}
      onNext={onNext}
      onFieldFocus={onFieldFocus}
      step={1}
      totalSteps={3}
    />,
    options
  );
  return { ...utils, onUpdate, onNext, onFieldFocus };
}

const nextDisabled = (getByLabelText: (l: string) => any) =>
  getByLabelText('Next').props.accessibilityState?.disabled === true;

/**
 * jest.setup.js renders TextInput/ScrollView as host strings, whose refs are
 * null under the test renderer. createNodeMock hands each ref a stand-in that
 * records which field focus() was called on.
 */
function focusRecorder() {
  const focused: string[] = [];
  const createNodeMock = (element: React.ReactElement) => ({
    focus: () => focused.push((element.props as { accessibilityLabel?: string }).accessibilityLabel ?? ''),
    scrollTo: jest.fn(),
  });
  return { focused, createNodeMock };
}

describe('StepTask template tap (SBA-03)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('prefills title, category and price, emits both analytics events, and stays on step 1', () => {
    const { getByLabelText, onUpdate, onNext, onFieldFocus } = renderStep();

    fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));

    expect(onFieldFocus).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith({
      title: 'Assemble my furniture',
      category: 'labor',
      amount: 40,
      isForHonor: false,
      description: 'One IKEA dresser and a bed frame, Sunday after 2pm',
      detailExampleId: 'assemble_furniture',
      workType: 'in_person',
    });
    expect(mockTrackEvent).toHaveBeenNthCalledWith(
      1,
      'category_selected',
      expect.objectContaining({
        surface: 'create_flow',
        category: 'labor',
        method: 'template',
        template_id: 'assemble_furniture',
      })
    );
    expect(mockTrackEvent).toHaveBeenNthCalledWith(
      2,
      'post_chip_tapped',
      expect.objectContaining({
        surface: 'create_flow',
        chip_id: 'assemble_furniture',
        category: 'labor',
        amount: 40,
      })
    );
    expect(onNext).not.toHaveBeenCalled();
  });

  // 2026-12-23: a first poster typed their own job, tapped a template row, and
  // it was replaced without a word. It went live as the wrong job.
  describe('over a title the poster wrote', () => {
    const OWN = { title: 'Hold my spot at the show', description: 'Doors at 6, I land at 7', amount: 60 };
    const promptEvents = () =>
      mockTrackEvent.mock.calls.filter((c) => c[0] === 'post_template_replace_prompt').map((c) => c[1]);

    it('asks first and changes nothing yet', () => {
      const { getByLabelText, getByTestId, onUpdate, onNext } = renderStep(OWN);
      fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));
      expect(getByTestId('template-replace')).toBeTruthy();
      expect(onUpdate).not.toHaveBeenCalled();
      expect(onNext).not.toHaveBeenCalled();
      expect(mockTrackEvent).not.toHaveBeenCalledWith('category_selected', expect.anything());
    });

    it('"Keep mine" keeps it all', () => {
      const { getByLabelText, getByTestId, onUpdate } = renderStep(OWN);
      fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));
      fireEvent.press(getByTestId('template-replace-keep'));
      expect(onUpdate).not.toHaveBeenCalled();
      expect(promptEvents().map((e) => e.action)).toEqual(['shown', 'kept']);
      expect(JSON.stringify(promptEvents())).not.toMatch(/spot|show"/);
    });

    it('"Replace it" replaces the title but stays here, because the details are about the old job', () => {
      const { getByLabelText, getByTestId, onUpdate, onNext } = renderStep(OWN);
      fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));
      fireEvent.press(getByTestId('template-replace-confirm'));
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(onUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({ title: 'Assemble my furniture', amount: 40 }));
      expect(onUpdate.mock.calls[0][0]).not.toHaveProperty('description');
      expect(onNext).not.toHaveBeenCalled();
      expect(promptEvents().map((e) => e.action)).toEqual(['shown', 'replaced']);
    });

    it('does not ask when the title came from another template', () => {
      const { getByLabelText, queryByTestId, onUpdate } = renderStep({ title: 'Paint a room' });
      fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));
      expect(queryByTestId('template-replace')).toBeNull();
      expect(onUpdate).toHaveBeenCalledTimes(1);
    });
  });

  // The online template's example says "done remotely". Without a work type
  // the tap left the job in person and the Where step asked for an address.
  it('the online template sets the job to Online and clears any address, as choosing Online does', () => {
    const { getByLabelText, onUpdate } = renderStep({
      location: '12 Elm St',
      latitude: 40.1,
      longitude: -75.2,
      neighborhood: 'Elmwood',
      zipCode: '19104',
    });

    fireEvent.press(getByLabelText('Help me with an online task, suggested $30'));

    const patch = onUpdate.mock.calls[0][0];
    expect(patch).toEqual(
      expect.objectContaining({ title: 'Help me with an online task', category: 'tech', workType: 'online', location: '' })
    );
    for (const key of ['latitude', 'longitude', 'neighborhood', 'zipCode']) {
      expect(patch).toHaveProperty(key, undefined);
    }
  });

  it('an in-person template keeps the address the poster gave', () => {
    const { getByLabelText, onUpdate } = renderStep({ location: '12 Elm St', latitude: 40.1, longitude: -75.2 });

    fireEvent.press(getByLabelText('Paint a room, suggested $120'));

    const patch = onUpdate.mock.calls[0][0];
    expect(patch.workType).toBe('in_person');
    for (const key of ['location', 'latitude', 'longitude', 'neighborhood', 'zipCode']) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it('an in-person template moves a job that was Online back to in person', () => {
    const { getByLabelText, onUpdate } = renderStep({ workType: 'online', location: '' });

    fireEvent.press(getByLabelText('Do my yard work, suggested $50'));

    expect(onUpdate.mock.calls[0][0].workType).toBe('in_person');
  });

  it('focuses the required details field', () => {
    const { focused, createNodeMock } = focusRecorder();
    const { getByLabelText } = renderStep({}, { createNodeMock });

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    expect(focused).toEqual([DETAIL_LABEL]);
  });

  it('keeps details the poster already typed', () => {
    const { getByLabelText, onUpdate } = renderStep({ description: 'Sunday after 2pm, two flights up' });

    fireEvent.press(getByLabelText('Help me move in, suggested $90'));

    expect(onUpdate.mock.calls[0][0]).not.toHaveProperty('description');
  });

  it('keeps the templates and their order', () => {
    const { getAllByLabelText } = renderStep();
    const rows = getAllByLabelText(/, suggested \$\d+$/).map((r: any) => r.props.accessibilityLabel);
    expect(rows).toEqual([
      // #1314: the jobs people post, in the owner's order.
      'Take my trash to the dump, suggested $30',
      'Do my yard work, suggested $50',
      'Help me move in, suggested $90',
      'Clean my place, suggested $80',
      'Paint a room, suggested $120',
      'Make a store run for me, suggested $20',
      'Fix something at my place, suggested $35',
      'Jumpstart my car, suggested $25',
      'Pick up and drop off an item, suggested $30',
      'Assemble my furniture, suggested $40',
      'Help me with an online task, suggested $30',
    ]);
  });
});

describe('StepTask "What exactly, and when?" field', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows the label and a placeholder that fits the template', () => {
    const { getByText, getByLabelText } = renderStep({ title: 'Jumpstart my car' });
    expect(getByText(DETAIL_LABEL)).toBeTruthy();
    expect(getByLabelText(DETAIL_LABEL).props.placeholder).toBe(
      'Dead battery in my driveway, I have jumper cables, this morning before 10am'
    );
  });

  it('uses a generic placeholder for a typed title', () => {
    const { getByLabelText } = renderStep({ title: 'Fix my bike chain' });
    expect(getByLabelText(DETAIL_LABEL).props.placeholder).toBe(
      'Two boxes from my car up to the 3rd floor, Sunday after 2pm'
    );
  });

  it('saves what the poster types as the description', () => {
    const { getByLabelText, onUpdate } = renderStep({ title: 'Jumpstart my car' });
    fireEvent.changeText(getByLabelText(DETAIL_LABEL), 'Saturday 9am, 30 minutes');
    expect(onUpdate).toHaveBeenCalledWith({ description: 'Saturday 9am, 30 minutes' });
  });

  it('shows what is already in the draft (resumed draft, or Back from step 2)', () => {
    const { getByLabelText } = renderStep({ title: 'Jumpstart my car', description: 'Saturday 9am, 30 minutes' });
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('Saturday 9am, 30 minutes');
  });

  it('keeps Next off until title and details together hold 3 words', () => {
    const short = renderStep({ title: 'Bike chain', description: '' });
    expect(nextDisabled(short.getByLabelText)).toBe(true);
    short.unmount();

    const enough = renderStep({ title: 'Bike chain', description: 'slips' });
    expect(nextDisabled(enough.getByLabelText)).toBe(false);
    fireEvent.press(enough.getByLabelText('Next'));
    expect(enough.onNext).toHaveBeenCalledTimes(1);
  });

  it('a title of 3 words needs no details, and the hint still asks for them', () => {
    const { getByLabelText, getByTestId } = renderStep({ title: 'Fix my bike chain', description: '' });
    expect(nextDisabled(getByLabelText)).toBe(false);
    expect(getByTestId('step-task-hint')).toHaveTextContent('Add when and details to get more replies');
  });

  it('does not count whitespace as words', () => {
    const { getByLabelText } = renderStep({ title: 'Bike chain', description: '   ' });
    expect(nextDisabled(getByLabelText)).toBe(true);
  });

  it('counts down the words still needed', () => {
    const { getByText } = renderStep({ title: 'Bike chain', description: '' });
    expect(getByText('1 more word')).toBeTruthy();
  });

  it('still requires a valid title', () => {
    const { getByLabelText } = renderStep({ title: 'abc', description: TWENTY });
    expect(nextDisabled(getByLabelText)).toBe(true);
  });

  it('blocks contact details in the details field', () => {
    const { getByLabelText, getByText } = renderStep({
      title: 'Jumpstart my car',
      description: 'Saturday morning, text me at 410-555-1212',
    });
    expect(getByText(CONTACT_INFO_ERROR)).toBeTruthy();
    expect(nextDisabled(getByLabelText)).toBe(true);
  });

  it('moves from the title to the details field on return, rather than advancing', () => {
    const { focused, createNodeMock } = focusRecorder();
    const { getByLabelText, onNext } = renderStep({ title: 'Jumpstart my car' }, { createNodeMock });

    fireEvent(getByLabelText('What do you need done?'), 'submitEditing');

    expect(focused).toEqual([DETAIL_LABEL]);
    expect(onNext).not.toHaveBeenCalled();
  });
});

describe('StepTask contextual help tooltips', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('emits post_help_opened with the term when the bounty tooltip opens', () => {
    const { getByLabelText } = renderStep({ title: 'Existing title' });

    fireEvent.press(getByLabelText('Help: How a bounty works'));

    expect(mockTrackEvent).toHaveBeenCalledWith(
      'post_help_opened',
      expect.objectContaining({ surface: 'create_flow', step_index: 1, term: 'bounty' })
    );
  });
});

/** StepTask with a live draft, so a template tap's patch reaches the fields. */
function LiveStep({
  initial = {},
  onNext = jest.fn(),
  onPatch = jest.fn(),
  onTemplateAdvance,
}: {
  initial?: Record<string, unknown>;
  onNext?: () => void;
  onPatch?: (patch: Record<string, unknown>) => void;
  /** Omitted: a template tap stays on step 1 (as before 2026-12-07). */
  onTemplateAdvance?: (template: { id: string }) => void;
}) {
  const [draft, setDraft] = useState<any>({
    title: '',
    description: '',
    amount: 0,
    isForHonor: false,
    category: 'other',
    workType: 'in_person',
    ...initial,
  });
  return (
    <StepTask
      draft={draft}
      onUpdate={(patch) => {
        onPatch(patch);
        setDraft((d: any) => ({ ...d, ...patch }));
      }}
      onNext={onNext}
      onTemplateAdvance={onTemplateAdvance}
      step={1}
      totalSteps={3}
    />
  );
}

const WALK_EXAMPLE = 'Dead battery in my driveway, I have jumper cables, this morning before 10am';
const MOVE_EXAMPLE = 'Carry boxes and a couch up 2 flights, Saturday 10am to 1pm';
const EXAMPLE_LABEL = 'Example — change it to your task';
const OWN_EXAMPLE_LABEL = 'Example from the template — edit anything that’s different';

describe('StepTask template example as draft text (composer-template-details)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTemplateDetailsOn = true;
  });

  it('without onTemplateAdvance: writes the example into an empty field, focuses it and selects all of it', async () => {
    const focused: string[] = [];
    const selections: [number, number][] = [];
    const createNodeMock = (element: React.ReactElement) => ({
      focus: () => focused.push((element.props as { accessibilityLabel?: string }).accessibilityLabel ?? ''),
      setSelection: (start: number, end: number) => selections.push([start, end]),
      scrollTo: jest.fn(),
    });
    const { getByLabelText, getByText } = render(<LiveStep />, { createNodeMock });

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    const field = getByLabelText(DETAIL_LABEL);
    expect(field.props.value).toBe(WALK_EXAMPLE);
    expect(field.props.selectTextOnFocus).toBe(true);
    expect(getByText(OWN_EXAMPLE_LABEL)).toBeTruthy();
    expect(focused).toEqual([DETAIL_LABEL]);
    await waitFor(() => expect(selections).toEqual([[0, WALK_EXAMPLE.length]]));
  });

  it('keeps text the poster wrote, and writes nothing over it', () => {
    const onPatch = jest.fn();
    const { getByLabelText, queryByText } = render(
      <LiveStep initial={{ description: 'abc' }} onPatch={onPatch} />
    );

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    expect(onPatch.mock.calls[0][0]).not.toHaveProperty('description');
    expect(onPatch.mock.calls[0][0]).not.toHaveProperty('detailExampleId');
    expect(getByLabelText(DETAIL_LABEL).props.value).toBe('abc');
    expect(queryByText(EXAMPLE_LABEL)).toBeNull();
  });

  it("replaces another template's untouched example", () => {
    const { getByLabelText } = render(<LiveStep />);
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    fireEvent.press(getByLabelText('Help me move in, suggested $90'));

    expect(getByLabelText(DETAIL_LABEL).props.value).toBe(MOVE_EXAMPLE);
  });

  it("enables Next with the template's own example untouched (Back from step 2)", () => {
    const onNext = jest.fn();
    const { getByLabelText, getByTestId, getByText } = render(
      <LiveStep onNext={onNext} initial={{ title: 'Jumpstart my car', description: `${WALK_EXAMPLE}  `, detailExampleId: 'jumpstart_car' }} />
    );
    expect(getByText(OWN_EXAMPLE_LABEL)).toBeTruthy();
    expect(nextDisabled(getByLabelText)).toBe(false);
    expect(getByTestId('step-task-hint')).toHaveTextContent('Location and reward come next');
    fireEvent.press(getByLabelText('Next'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('keeps Next disabled for an example left under a typed title, and says why', () => {
    const onNext = jest.fn();
    const { getByLabelText, getByTestId, getByText, queryByText } = render(<LiveStep onNext={onNext} />);
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));
    fireEvent.changeText(getByLabelText('What do you need done?'), 'Jumpstart my old truck');

    expect(getByText(EXAMPLE_LABEL)).toBeTruthy();
    expect(nextDisabled(getByLabelText)).toBe(true);
    expect(getByTestId('step-task-hint')).toHaveTextContent('Change the example to continue');
    // No red line until the field loses focus.
    expect(queryByText(UNEDITED_EXAMPLE_ERROR)).toBeNull();
    fireEvent(getByLabelText(DETAIL_LABEL), 'blur');
    expect(queryByText(UNEDITED_EXAMPLE_ERROR)).toBeTruthy();

    fireEvent.press(getByTestId('blocked-tap-capture'));
    expect(onNext).not.toHaveBeenCalled();
    expect(getByTestId('step-task-hint')).toHaveTextContent('Change the example to what you need, and when');
  });

  it('enables Next after one edit, even to a few letters', () => {
    const onNext = jest.fn();
    const { getByLabelText, queryByText } = render(<LiveStep onNext={onNext} />);
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    fireEvent.changeText(getByLabelText(DETAIL_LABEL), 'Sun 8am');

    expect(queryByText(EXAMPLE_LABEL)).toBeNull();
    expect(nextDisabled(getByLabelText)).toBe(false);
    fireEvent.press(getByLabelText('Next'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('a retyped short title still needs 3 words in all', () => {
    const { getByLabelText, getByText } = render(<LiveStep />);
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));
    fireEvent.changeText(getByLabelText(DETAIL_LABEL), 'Sunday');

    fireEvent.changeText(getByLabelText('What do you need done?'), 'Beagles');

    expect(nextDisabled(getByLabelText)).toBe(true);
    expect(getByText('1 more word')).toBeTruthy();
  });

  it('typed title, typed details: words in either box count', () => {
    const { getByLabelText } = render(<LiveStep initial={{ title: 'Bike chain' }} />);
    expect(nextDisabled(getByLabelText)).toBe(true);
    fireEvent.changeText(getByLabelText(DETAIL_LABEL), 'slips');
    expect(nextDisabled(getByLabelText)).toBe(false);
  });

  it('with the flag off, a template tap writes no details (the example stays a placeholder)', () => {
    mockTemplateDetailsOn = false;
    const onPatch = jest.fn();
    const { getByLabelText, queryByText } = render(<LiveStep onPatch={onPatch} />);

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    expect(onPatch.mock.calls[0][0]).not.toHaveProperty('description');
    const field = getByLabelText(DETAIL_LABEL);
    expect(field.props.value).toBe('');
    expect(field.props.placeholder).toBe(WALK_EXAMPLE);
    expect(queryByText(EXAMPLE_LABEL)).toBeNull();
    // The template's title alone has the 3 words.
    expect(nextDisabled(getByLabelText)).toBe(false);
  });
});

describe('StepTask template tap advances to step 2 (2026-12-07)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTemplateDetailsOn = true;
  });

  it('fills title, category, price and the editable example, then advances once the draft has landed', async () => {
    const seen: { id: string; title: string; description: string }[] = [];
    function Probe() {
      const [draft, setDraft] = useState<any>({ title: '', description: '', amount: 0, isForHonor: false, category: 'other', workType: 'in_person' });
      return (
        <StepTask
          draft={draft}
          onUpdate={(patch) => setDraft((d: any) => ({ ...d, ...patch }))}
          onNext={jest.fn()}
          onTemplateAdvance={(t) => seen.push({ id: t.id, title: draft.title, description: draft.description })}
          step={1}
          totalSteps={3}
        />
      );
    }
    const { getByLabelText } = render(<Probe />);

    fireEvent.press(getByLabelText('Fix something at my place, suggested $35'));

    await waitFor(() => expect(seen).toHaveLength(1));
    // The host is called after the filled-in draft rendered, so it reads it.
    expect(seen[0]).toEqual({
      id: 'home_repair',
      title: 'Fix something at my place',
      description: 'Tighten a loose cabinet door and patch a small hole in drywall, Sunday afternoon',
    });
    expect(mockTrackEvent).toHaveBeenCalledWith('category_selected', expect.objectContaining({ method: 'template', template_id: 'home_repair' }));
  });

  it('does not focus the details or open the keyboard on the way out', async () => {
    const { focused, createNodeMock } = focusRecorder();
    const onTemplateAdvance = jest.fn();
    const { getByLabelText } = render(<LiveStep onTemplateAdvance={onTemplateAdvance} />, { createNodeMock });

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    await waitFor(() => expect(onTemplateAdvance).toHaveBeenCalledTimes(1));
    expect(focused).toEqual([]);
  });

  it('a rapid second tap does nothing: one patch, one advance', async () => {
    const onTemplateAdvance = jest.fn();
    const onPatch = jest.fn();
    const { getByLabelText } = render(<LiveStep onTemplateAdvance={onTemplateAdvance} onPatch={onPatch} />);

    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));
    fireEvent.press(getByLabelText('Help me move in, suggested $90'));
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));

    await waitFor(() => expect(onTemplateAdvance).toHaveBeenCalledTimes(1));
    expect(onTemplateAdvance.mock.calls[0][0].id).toBe('jumpstart_car');
    expect(onPatch).toHaveBeenCalledTimes(1);
  });

  it.each(TASK_TEMPLATES.map((t) => [`${t.title}, suggested $${t.amount}`, t.id]))('%s advances', async (label, id) => {
    const onTemplateAdvance = jest.fn();
    const { getByLabelText } = render(<LiveStep onTemplateAdvance={onTemplateAdvance} />);
    fireEvent.press(getByLabelText(label));
    await waitFor(() => expect(onTemplateAdvance).toHaveBeenCalledTimes(1));
    expect(onTemplateAdvance.mock.calls[0][0].id).toBe(id);
  });

  it("keeps the poster's own details and advances when they already pass", async () => {
    const onTemplateAdvance = jest.fn();
    const onPatch = jest.fn();
    const own = 'Two boxes up to the 3rd floor, Sunday after 2pm';
    const { getByLabelText } = render(
      <LiveStep initial={{ description: own }} onTemplateAdvance={onTemplateAdvance} onPatch={onPatch} />
    );
    fireEvent.press(getByLabelText('Help me move in, suggested $90'));
    await waitFor(() => expect(onTemplateAdvance).toHaveBeenCalledTimes(1));
    expect(onPatch.mock.calls[0][0]).not.toHaveProperty('description');
  });

  it("stays on step 1, on the details, when the poster's own details hold contact details", async () => {
    const { focused, createNodeMock } = focusRecorder();
    const onTemplateAdvance = jest.fn();
    const { getByLabelText, getByText } = render(
      <LiveStep initial={{ description: 'text me at 410-555-1212' }} onTemplateAdvance={onTemplateAdvance} />,
      { createNodeMock }
    );
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));
    await waitFor(() => expect(focused).toEqual([DETAIL_LABEL]));
    expect(onTemplateAdvance).not.toHaveBeenCalled();
    expect(getByText(CONTACT_INFO_ERROR)).toBeTruthy();
  });

  it('with the flag off, a template tap writes no details and still advances: the title has the words', async () => {
    mockTemplateDetailsOn = false;
    const onTemplateAdvance = jest.fn();
    const onPatch = jest.fn();
    const { getByLabelText } = render(<LiveStep onTemplateAdvance={onTemplateAdvance} onPatch={onPatch} />);
    fireEvent.press(getByLabelText('Jumpstart my car, suggested $25'));
    await waitFor(() => expect(onTemplateAdvance).toHaveBeenCalledTimes(1));
    expect(onPatch.mock.calls[0][0]).not.toHaveProperty('description');
  });
});
