/**
 * Nothing in the job chat is under 14px (standards: 17px body, nothing under
 * 14px). The off-platform disclaimer was 11px and the header's second line
 * 12px (Whole-Job Test E2E-13). Scans every literal fontSize in the chat's
 * files and the message bubble's size table.
 */
jest.mock('expo-image', () => ({ Image: 'Image' }));

import { readFileSync } from 'fs';
import path from 'path';
import { MESSAGE_FONT_SIZE } from '../../components/MessageBubble';

const root = path.resolve(__dirname, '../..');
const FILES = [
  'app/tabs/chat-detail-screen.tsx',
  'app/tabs/bounty-thread/[bountyId].tsx',
  'components/bounty-inbox/interactive-message-card.tsx',
  'components/bounty-inbox/job-thread-bits.tsx',
  'components/chat-safety-warning.tsx',
];

describe.each(FILES)('%s', (file) => {
  it('has no text under 14px', () => {
    const source = readFileSync(path.join(root, file), 'utf8');
    const small = [...source.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)]
      .filter((m) => Number(m[1]) < 14)
      .map((m) => `${file}:${source.slice(0, m.index).split('\n').length} fontSize ${m[1]}`);
    expect(small).toEqual([]);
  });
});

it('every message bubble size is at least 14px', () => {
  for (const [name, size] of Object.entries(MESSAGE_FONT_SIZE)) expect([name, size >= 14]).toEqual([name, true]);
});
