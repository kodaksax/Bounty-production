import { AccessibilityInfo } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { StepTask } from '../../app/screens/CreateBounty/quick/StepTask';
import {
  STARTER_TEMPLATE_IDS,
  STARTER_TEMPLATES,
  TASK_TEMPLATES,
} from '../../app/screens/CreateBounty/quick/taskTemplates';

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

jest.mock('../../lib/experiments/composer-template-details', () => ({
  useComposerTemplateDetails: () => true,
}));

function renderStep(draftOverrides: Record<string, unknown> = {}) {
  const onUpdate = jest.fn();
  const onTemplateAdvance = jest.fn();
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
      onNext={jest.fn()}
      onTemplateAdvance={onTemplateAdvance}
      step={1}
      totalSteps={3}
    />
  );
  return { ...utils, onUpdate, onTemplateAdvance };
}

describe('starter jobs on an empty step 1', () => {
  beforeEach(() => jest.clearAllMocks());

  it('are trash run, junk haul-away and yard work, each with a price inside the approved website range', () => {
    expect(STARTER_TEMPLATE_IDS).toEqual(['trash_run', 'junk_removal', 'yard_work']);
    const byId = Object.fromEntries(STARTER_TEMPLATES.map((t) => [t.id, t]));
    // Website DMV ranges the owner approved on 2027-01-01.
    expect(byId.trash_run.amount).toBeGreaterThanOrEqual(25);
    expect(byId.trash_run.amount).toBeLessThanOrEqual(40);
    expect(byId.junk_removal.amount).toBeGreaterThanOrEqual(60);
    expect(byId.junk_removal.amount).toBeLessThanOrEqual(150);
    // The server's in-person description rule needs over 20 characters.
    for (const t of STARTER_TEMPLATES) expect(t.detailExample.length).toBeGreaterThan(20);
  });

  it('show at the top of the card while both fields are empty, and are not repeated in the list below', () => {
    const { getByTestId, getAllByLabelText } = renderStep();
    expect(getByTestId('step-task-starters')).toBeTruthy();
    for (const t of STARTER_TEMPLATES) {
      expect(getAllByLabelText(`${t.title}, suggested $${t.amount}`)).toHaveLength(1);
      expect(getByTestId(`step-task-starter-${t.id}`)).toBeTruthy();
    }
    // The rest of the list is still there.
    const others = TASK_TEMPLATES.filter((t) => !STARTER_TEMPLATES.includes(t));
    for (const t of others) expect(getAllByLabelText(`${t.title}, suggested $${t.amount}`)).toHaveLength(1);
  });

  it('go away once the poster has typed a title or details, and the full list comes back', () => {
    for (const overrides of [{ title: 'Walk my dog' }, { description: 'Saturday morning' }]) {
      const { queryByTestId, getAllByLabelText, unmount } = renderStep(overrides);
      expect(queryByTestId('step-task-starters')).toBeNull();
      for (const t of TASK_TEMPLATES) expect(getAllByLabelText(`${t.title}, suggested $${t.amount}`)).toHaveLength(1);
      unmount();
    }
  });

  it('a tap fills in the job, details and price like any template, and says it came from the starters', () => {
    const { getByTestId, onUpdate } = renderStep();
    fireEvent.press(getByTestId('step-task-starter-junk_removal'));

    const junk = STARTER_TEMPLATES.find((t) => t.id === 'junk_removal')!;
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: junk.title,
        category: junk.category,
        amount: junk.amount,
        description: junk.detailExample,
        detailExampleId: 'junk_removal',
        workType: 'in_person',
      })
    );
    expect(mockTrackEvent).toHaveBeenCalledWith(
      'category_selected',
      expect.objectContaining({ method: 'template', template_id: 'junk_removal', template_surface: 'starter' })
    );
    expect(mockTrackEvent).toHaveBeenCalledWith(
      'post_chip_tapped',
      expect.objectContaining({ chip_id: 'junk_removal', amount: junk.amount, template_surface: 'starter' })
    );
  });

  it('a tap in the list below is marked as the list', () => {
    const { getByLabelText } = renderStep({ title: 'Something else' });
    fireEvent.press(getByLabelText('Assemble my furniture, suggested $40'));
    expect(mockTrackEvent).toHaveBeenCalledWith(
      'category_selected',
      expect.objectContaining({ template_id: 'assemble_furniture', template_surface: 'list' })
    );
  });
});
