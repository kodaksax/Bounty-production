/**
 * Chat photos, dispute evidence and completion proof go to the private bucket,
 * from every screen that uploads them, and every screen that shows them signs
 * the link again (#1161). A screen that skips either part looks fine in review
 * and in the app: the first exposes the file, the second breaks after a week.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const UPLOADS: [string, 'messages' | 'disputes' | 'proofs'][] = [
  ['app/tabs/chat-detail-screen.tsx', 'messages'],
  ['app/tabs/full-chat-detail-screen.tsx', 'messages'],
  ['app/dispute/[disputeId].tsx', 'disputes'],
  ['app/bounty/[id]/dispute.tsx', 'disputes'],
  ['components/workflow-dispute-modal.tsx', 'disputes'],
  ['components/bounty-inbox/submit-work-sheet.tsx', 'proofs'],
  ['app/in-progress/[bountyId]/hunter/review-and-verify.tsx', 'proofs'],
  ['components/my-posting-expandable.tsx', 'proofs'],
];

describe('uploads', () => {
  it.each(UPLOADS)('%s uploads %s privately', (file, kind) => {
    const src = read(file);
    expect(src).toContain('bucket: PRIVATE_MEDIA_BUCKET');
    expect(src).toContain(`privateMediaFolder('${kind}'`);
    expect(src).not.toMatch(/bucket: '(bounty-)?attachments'/);
  });

  it('photos on the listing itself stay public', () => {
    expect(read('app/screens/CreateBounty/quick/StepPhotos.tsx')).toContain("bucket: 'bounty-attachments'");
  });
});

describe('display', () => {
  it.each([
    ['components/MessageBubble.tsx', /<MediaImage\s+uri=\{mediaUrl\}/],
    ['components/poster/media.tsx', /<MediaImage uri=\{photo\.uri\}/],
    ['components/bounty-inbox/submit-work-sheet.tsx', /<MediaImage uri=\{p\.uri \|\| p\.remoteUri\}/],
    ['components/attachment-viewer-modal.tsx', /useMediaLink\(visible \? storedUri : null\)/],
    ['components/admin/bounty-case/WorkTab.tsx', /await mediaLink\(url\)/],
  ])('%s asks for a current link', (file, pattern) => {
    expect(read(file)).toMatch(pattern);
  });
});

describe('the database and the app agree on the path', () => {
  const sql = read('supabase/migrations/20261216110000_private_media_bucket.sql');

  it('uses the same bucket and the same three folders', () => {
    const ts = read('lib/services/private-media.ts');
    expect(ts).toContain("PRIVATE_MEDIA_BUCKET = 'private-media'");
    expect(ts).toContain("PrivateMediaKind = 'messages' | 'disputes' | 'proofs'");
    expect(sql).toContain("'^(messages|proofs|disputes)/(");
    expect(sql).toContain("'private-media', 'private-media', false");
  });

  it('accepts every size the app lets people pick', () => {
    const limitMB = Number(sql.match(/'private-media', false, (\d+)/)?.[1]) / 1024 / 1024;
    const sizes = UPLOADS.flatMap(([file]) => [...read(file).matchAll(/maxSizeMB: (\d+)/g)].map(m => Number(m[1])));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(limitMB);
  });
});
