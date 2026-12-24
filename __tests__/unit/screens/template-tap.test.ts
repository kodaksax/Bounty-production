/**
 * What a template tap does to a draft (quick/templateTap.ts). The first case
 * is the 2026-12-23 first poster's second try: a template over a job whose
 * details a time chip had written.
 */
import { planTemplateTap, replacesOwnTitle } from '../../../app/screens/CreateBounty/quick/templateTap';
import { TASK_TEMPLATES } from '../../../app/screens/CreateBounty/quick/taskTemplates';

const template = (id: string) => TASK_TEMPLATES.find((t) => t.id === id)!;
const draft = (over: Record<string, unknown> = {}) =>
  ({ title: '', description: '', amount: 0, isForHonor: false, category: 'other', workType: 'in_person', ...over }) as any;
const plan = (d: any, id: string, templateDetailsOn = true) => planTemplateTap(d, template(id), { templateDetailsOn });

it('details a time chip wrote follow the new title, never the old job', () => {
  const p = plan(
    draft({ title: 'Hold my spot in the merch line', description: 'Hold my spot in the merch line, this weekend.', whenChipId: 'this_weekend' }),
    'home_repair'
  );
  expect(p.patch.title).toBe(template('home_repair').title);
  expect(p.patch.description).toBe(`${template('home_repair').title}, this weekend.`);
  expect(p.checkDetails).toBe(false);
});

it('details written for another job stay, and hold the poster on step 1', () => {
  const p = plan(draft({ title: 'Walk my two dogs', description: 'Both are friendly, leash by the door' }), 'home_repair');
  expect(p.patch).not.toHaveProperty('description');
  expect(p).toMatchObject({ checkDetails: true, advance: false });
});

it('details written before any title move on with the template', () => {
  const p = plan(draft({ description: 'Sunday after 2pm, two flights up' }), 'home_repair');
  expect(p.patch).not.toHaveProperty('description');
  expect(p).toMatchObject({ checkDetails: false, advance: true });
});

it('empty details get the example, when that is on', () => {
  expect(plan(draft(), 'home_repair').patch.description).toBe(template('home_repair').detailExample);
  expect(plan(draft(), 'home_repair', false).patch).not.toHaveProperty('description');
});

it.each([
  ['a job of their own', 'Hold my spot at the show', true],
  ['a template title', TASK_TEMPLATES[0].title, false],
  ['nothing', '', false],
  ['a few letters', 'ab', false],
])('asks before replacing: %s', (_name, title, asks) => expect(replacesOwnTitle({ title })).toBe(asks));
