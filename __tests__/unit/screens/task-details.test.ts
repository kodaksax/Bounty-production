/**
 * Step-1 details rules for the composer-template-details flag
 * (app/screens/CreateBounty/quick/taskDetails.ts).
 */

import {
  detailsSourceFor,
  FEW_WORDS_ERROR,
  isOwnTemplateExample,
  isTemplateExample,
  MIN_OWN_WORDS,
  ownWordCount,
  UNEDITED_EXAMPLE_ERROR,
  validateTaskDetail,
  wordsMissing,
} from 'app/screens/CreateBounty/quick/taskDetails';
import { stepTaskBlockedNotice, stepTaskHint } from 'app/screens/CreateBounty/quick/stepTaskCopy';
import { TASK_TEMPLATES } from 'app/screens/CreateBounty/quick/taskTemplates';
import { isComposerTemplateDetailsOn } from 'lib/experiments/composer-template-details';
import { validateDescription } from 'lib/utils/bounty-validation';

const WALK_EXAMPLE = 'Dead battery in my driveway, I have jumper cables, this morning before 10am';
const fromTemplate = { title: 'Jumpstart my car', detailExampleId: 'jumpstart_car' };

describe('isTemplateExample', () => {
  it('matches any template example, ignoring surrounding whitespace', () => {
    expect(isTemplateExample(WALK_EXAMPLE)).toBe(true);
    expect(isTemplateExample(`  ${WALK_EXAMPLE}\n`)).toBe(true);
  });

  it('does not match an edit, an empty field or the generic placeholder', () => {
    expect(isTemplateExample(`${WALK_EXAMPLE}!`)).toBe(false);
    expect(isTemplateExample('')).toBe(false);
    expect(isTemplateExample('Two boxes from my car up to the 3rd floor, Sunday after 2pm')).toBe(false);
  });
});

describe('validateTaskDetail', () => {
  it("passes a template's own unedited example under that template's title", () => {
    expect(validateTaskDetail({ ...fromTemplate, description: WALK_EXAMPLE })).toBeNull();
    expect(validateTaskDetail({ ...fromTemplate, description: `  ${WALK_EXAMPLE} ` })).toBeNull();
  });

  it('refuses an unedited example under a typed title or another template', () => {
    expect(validateTaskDetail({ title: 'Fix my bike chain', description: WALK_EXAMPLE })).toBe(
      UNEDITED_EXAMPLE_ERROR
    );
    expect(validateTaskDetail({ title: 'Help me move in', description: WALK_EXAMPLE, detailExampleId: 'jumpstart_car' })).toBe(
      UNEDITED_EXAMPLE_ERROR
    );
  });

  it.each(TASK_TEMPLATES.map((t) => [t.id, t]))(
    '%s: its example passes step 1 and the 20-letter rule the server can enforce',
    (_id, template) => {
      const draft = { title: template.title, description: template.detailExample, detailExampleId: template.id };
      expect(isOwnTemplateExample(draft)).toBe(true);
      expect(validateTaskDetail(draft)).toBeNull();
      expect(validateDescription(template.detailExample)).toBeNull();
      // posting_policy_config.require_in_person_description applies this one:
      // 20 trimmed characters, more than the composer's 10.
      expect(template.detailExample.trim().length).toBeGreaterThanOrEqual(20);
    }
  );

  it('passes any edit of the example under a template title, even a short one', () => {
    expect(validateTaskDetail({ ...fromTemplate, description: 'Sunday 8am' })).toBeNull();
    expect(validateTaskDetail({ ...fromTemplate, description: 'x' })).toBeNull();
  });

  it('needs 3 words across title and details, and the details may be empty', () => {
    expect(MIN_OWN_WORDS).toBe(3);
    expect(validateTaskDetail({ title: 'Fix my bike chain', description: '' })).toBeNull();
    expect(validateTaskDetail({ title: 'Jumpstart my car', description: '   ' })).toBeNull();
    expect(validateTaskDetail({ title: 'Trash', description: 'two bags' })).toBeNull();
    expect(validateTaskDetail({ title: 'Trash pickup', description: '' })).toBe(FEW_WORDS_ERROR);
    expect(validateTaskDetail({ title: 'Help', description: '' })).toBe(FEW_WORDS_ERROR);
    expect(validateTaskDetail({ title: '', description: '' })).toBe(FEW_WORDS_ERROR);
    expect(wordsMissing({ title: 'Help', description: '' })).toBe(2);
  });

  it("doesn't count what a time chip wrote", () => {
    // The chip's sentence from the title alone adds nothing.
    expect(ownWordCount({ title: 'Trash pickup', description: 'Trash pickup, today.', whenChipId: 'today' })).toBe(2);
    expect(ownWordCount({ title: '', description: 'Any day this week.', whenChipId: 'this_week' })).toBe(0);
    // The poster's own words around it do count.
    expect(
      ownWordCount({ title: 'Trash pickup', description: 'Trash pickup, today. Two bags', whenChipId: 'today' })
    ).toBe(6);
    // Maggie, 2026-12-16: "Any day this week" first, then the job in the title.
    expect(
      validateTaskDetail({
        title: 'Take my trash to the curb',
        description: 'Take my trash to the curb, any day this week.',
        whenChipId: 'this_week',
      })
    ).toBeNull();
  });
});

describe('detailsSourceFor', () => {
  it.each([
    [{ ...fromTemplate, description: WALK_EXAMPLE }, 'template_example'],
    [{ ...fromTemplate, description: 'Sunday 8am' }, 'template_edited'],
    [{ title: 'Jumpstart my car', description: 'Sunday 8am, thirty min' }, 'typed'],
    [{ title: 'Jumpstart my car', description: '' }, 'typed'],
  ])('%j is %s', (draft, expected) => {
    expect(detailsSourceFor(draft)).toBe(expected);
  });
});

describe('composer-template-details flag', () => {
  it('is on unless set to false or control', () => {
    expect(isComposerTemplateDetailsOn(undefined)).toBe(true);
    expect(isComposerTemplateDetailsOn(true)).toBe(true);
    expect(isComposerTemplateDetailsOn('test')).toBe(true);
    expect(isComposerTemplateDetailsOn(false)).toBe(false);
    expect(isComposerTemplateDetailsOn('control')).toBe(false);
  });
});

describe('step-1 copy for the example', () => {
  const base = { title: 'Jumpstart my car', missingField: 'description' as const };

  it('asks for a change while the example is untouched', () => {
    const input = { ...base, detail: WALK_EXAMPLE, uneditedExample: true };
    expect(stepTaskHint(input)).toBe('Change the example to continue');
    expect(stepTaskBlockedNotice(input)).toBe('Change the example to what you need, and when');
  });

  it('counts the words still needed, and asks for details without requiring them', () => {
    expect(stepTaskBlockedNotice({ ...base, title: 'Help', detail: '', wordsMissing: 2 })).toBe(
      'Add a few words about what you need — 2 more words'
    );
    expect(stepTaskHint({ ...base, detail: '', missingField: null })).toBe('Add when and details to get more replies');
    expect(stepTaskHint({ ...base, detail: 'Sunday', missingField: null })).toBe('Location and reward come next');
  });
});
