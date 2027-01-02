import type { MaterialIcons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';

type IconName = ComponentProps<typeof MaterialIcons>['name'];

export interface TaskTemplate {
  id: string;
  title: string;
  /** One of lib/constants/bounty-categories.ts's BOUNTY_CATEGORIES ids —
   * keeps template-originated bounties filterable in the feed the same way
   * as hand-picked categories. */
  category: string;
  amount: number;
  icon: IconName;
  /** Example answer to "What exactly, and when?" for this template. With the
   * composer-template-details flag on, a template tap writes it into an empty
   * details field as editable draft text and goes on to step 2; under this
   * template's title it counts as the answer (quick/taskDetails.ts). Keep it
   * over 20 characters: the server's in-person description rule needs that.
   * With the flag off it is the placeholder. */
  detailExample: string;
  /** Where the work happens. A tap sets it, so switching templates never
   * leaves a remote job in person or the other way round. Default in person. */
  workType?: 'online' | 'in_person';
}

// One-tap starting points for the jobs people actually post here, in the order
// the owner listed them (#1314, from historic demand). Ids of templates that
// were kept (trash_run, help_move_in, assemble_furniture) are unchanged, so
// template_id analytics stay comparable. Prices are rough anchors, checked
// against the median paid price of real posts where there were enough
// (trash $30, assembly $40, repairs $35); StepPay shows them as an editable,
// pre-filled amount. junk_removal was added on 2027-01-02 as one of the
// three starter jobs (STARTER_TEMPLATES below).
//
// Titles and examples must pass moderation_scan_content with no signal (all
// did on 2026-12-23): avoid "data entry", "pay for my order", "receive
// packages for", "remote work" and the like, which flag a listing.
export const TASK_TEMPLATES: TaskTemplate[] = [
  { id: 'trash_run', title: 'Take my trash to the dump', category: 'labor', amount: 30, icon: 'delete', detailExample: 'Take bags and bins from my home to the dump or curb. Tell helpers how many bags and when they can come.' },
  { id: 'junk_removal', title: 'Haul away my junk', category: 'labor', amount: 80, icon: 'delete-sweep', detailExample: 'Haul away a few pieces of old furniture or boxes from my home. List the items and which floor they\'re on.' },
  { id: 'yard_work', title: 'Do my yard work', category: 'labor', amount: 50, icon: 'grass', detailExample: 'Rake leaves, weed beds or tidy the yard. Tell helpers roughly how big the yard is and what tools you have.' },
  { id: 'help_move_in', title: 'Help me move in', category: 'labor', amount: 90, icon: 'local-shipping', detailExample: 'Carry boxes and a couch up 2 flights, Saturday 10am to 1pm' },
  { id: 'clean_home', title: 'Clean my place', category: 'labor', amount: 80, icon: 'cleaning-services', detailExample: 'Clean a 1-bedroom apartment, kitchen and bathroom included, Friday afternoon' },
  { id: 'paint_room', title: 'Paint a room', category: 'labor', amount: 120, icon: 'format-paint', detailExample: 'One 10x12 bedroom, paint and rollers provided, Saturday 9am to 3pm' },
  { id: 'store_run', title: 'Make a store run for me', category: 'delivery', amount: 20, icon: 'shopping-cart', detailExample: 'Grab 5 items from the grocery store and bring them to my door by 6pm' },
  { id: 'home_repair', title: 'Fix something at my place', category: 'labor', amount: 35, icon: 'build', detailExample: 'Tighten a loose cabinet door and patch a small hole in drywall, Sunday afternoon' },
  { id: 'jumpstart_car', title: 'Jumpstart my car', category: 'other', amount: 25, icon: 'battery-charging-full', detailExample: 'Dead battery in my driveway, I have jumper cables, this morning before 10am' },
  { id: 'pickup_dropoff', title: 'Pick up and drop off an item', category: 'delivery', amount: 30, icon: 'directions-car', detailExample: 'Pick up a lamp from a friend across town and bring it to my place, Thursday after 4pm' },
  { id: 'assemble_furniture', title: 'Assemble my furniture', category: 'labor', amount: 40, icon: 'handyman', detailExample: 'One IKEA dresser and a bed frame, Sunday after 2pm' },
  // Done remotely: the tap sets the job to Online, so the Where step asks for no address.
  { id: 'online_task', title: 'Help me with an online task', category: 'tech', amount: 30, icon: 'laptop', detailExample: 'Type 100 receipts into a spreadsheet I share, done remotely by Friday', workType: 'online' },
];

/**
 * The three jobs a new poster sees first, at the top of step 1, while both
 * fields are still empty (poster drop-off audit, Dec 2 to Jan 1: 7 of 25 left
 * the composer before typing a word, and the full list sits below the card).
 *
 * Examples are Bounty Marketing's copy (2027-01-02); titles unchanged. Prices
 * stay inside the ranges on the website's DMV pages the owner approved on
 * 2027-01-01 (trash runs $25-40, junk haul-away $60-150); yard work stays $50.
 * Re-run titles and examples through moderation_scan_content before shipping
 * new copy.
 */
export const STARTER_TEMPLATE_IDS = ['trash_run', 'junk_removal', 'yard_work'] as const;

export const STARTER_TEMPLATES: TaskTemplate[] = STARTER_TEMPLATE_IDS.map((id) => {
  const template = TASK_TEMPLATES.find((t) => t.id === id);
  if (!template) throw new Error(`Starter template ${id} is missing from TASK_TEMPLATES`);
  return template;
});

/** The template this title came from, derived so it survives drafts and Back. */
export function findTaskTemplateByTitle(title: string | undefined | null): TaskTemplate | undefined {
  const trimmed = (title || '').trim();
  return TASK_TEMPLATES.find((t) => t.title === trimmed);
}
