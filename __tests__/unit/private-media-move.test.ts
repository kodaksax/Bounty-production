/**
 * Moving files already sent out of the public bucket (#1161). The runner
 * writes to production rows, so what moves, where to, and what is left alone
 * is decided in plain functions and tested here.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import { privateMediaPath } from '../../lib/services/private-media';

jest.mock('../../lib/supabase', () => ({ supabase: {} }));

// The script is an ES module that Node runs directly; Jest here runs CommonJS.
const load = () => {
  const source = readFileSync(join(__dirname, '../../scripts/lib/private-media-move.mjs'), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  const mod = { exports: {} as any };
  new Function('module', 'exports', outputText)(mod, mod.exports);
  return mod.exports;
};
const { planMoves, publicSource, readProofItems, removableOriginals } = load();

const CHAT = 'aaaaaaaa-0000-4000-8000-000000000001';
const ME = 'BBBBBBBB-0000-4000-8000-000000000002';
const JOB = 'cccccccc-0000-4000-8000-000000000003';
const BASE = 'https://ref.supabase.co/storage/v1/object';
const pub = (path: string, bucket = 'bounty-attachments') => `${BASE}/public/${bucket}/${path}`;
const newLink = (path: string) => `${BASE}/sign/private-media/${path}?token=t`;
const linksFor = (files: any[]) => new Map(files.filter(f => f.path).map(f => [f.url, newLink(f.path)]));

it('moves a chat photo under its conversation and sender', () => {
  const [row] = planMoves({ messages: [{ id: 'm1', conversation_id: CHAT, sender_id: ME, media_url: pub('messages/17-0-photo.jpg'), attachment_url: null }] });
  expect(row).toMatchObject({ table: 'messages', id: 'm1', column: 'media_url' });
  expect(row.files[0].path).toBe(`messages/${CHAT}/${ME.toLowerCase()}/17-0-photo.jpg`);
  expect(privateMediaPath(row.after(linksFor(row.files)))).toBe(row.files[0].path);
});

it('moves evidence from either public bucket under the job', () => {
  const rows = planMoves({
    evidence: [
      { id: 'e1', bounty_id: JOB, uploaded_by: ME, content: pub('disputes/9/a.jpg') },
      { id: 'e2', bounty_id: JOB, uploaded_by: ME, content: pub('uploads/my%20file.pdf', 'attachments') },
    ],
  });
  expect(rows.map((r: any) => r.files[0].path)).toEqual([`disputes/${JOB}/${ME.toLowerCase()}/a.jpg`, `disputes/${JOB}/${ME.toLowerCase()}/my file.pdf`]);
  expect(rows[1].files[0].source).toEqual({ bucket: 'attachments', path: 'uploads/my file.pdf' });
});

describe('completion proof', () => {
  const items = [
    { id: '1', name: 'Kitchen', remoteUri: pub('bounties/1/proofs/a.jpg'), uri: 'file:///phone/a.jpg' },
    { id: '2', name: 'Receipt', url: pub('proofs/b.pdf') },
    { id: '3', name: 'Only on the phone', uri: 'file:///phone/c.jpg' },
    null,
  ];

  it.each([['an array', items], ['the JSON string older rows hold', JSON.stringify(items)]])('rewrites links and nothing else, stored as %s', (_n, proof_items) => {
    const [row] = planMoves({ submissions: [{ id: 's1', bounty_id: JOB, hunter_id: ME, proof_items }] });
    const after = row.after(linksFor(row.files));
    expect(typeof after).toBe(typeof proof_items);
    const next = readProofItems(after).items;
    expect(privateMediaPath(next[0].remoteUri)).toBe(`proofs/${JOB}/${ME.toLowerCase()}/a.jpg`);
    expect(privateMediaPath(next[1].url)).toBe(`proofs/${JOB}/${ME.toLowerCase()}/b.pdf`);
    expect(next[0]).toMatchObject({ id: '1', name: 'Kitchen', uri: 'file:///phone/a.jpg' });
    expect(next[0]).not.toHaveProperty('url');
    expect(next.slice(2)).toEqual([items[2], null]);
  });

  it('keeps the old link for a file that could not be copied', () => {
    const [row] = planMoves({ submissions: [{ id: 's1', bounty_id: JOB, hunter_id: ME, proof_items: items }] });
    const next = row.after(linksFor(row.files.slice(0, 1)));
    expect(next[1].url).toBe(items[1]!.url);
  });
});

it('leaves a file alone, with the reason, when its uploader is gone or it belongs to nothing', () => {
  const rows = planMoves({
    messages: [{ id: 'm1', conversation_id: CHAT, sender_id: null, media_url: pub('messages/1.jpg') }],
    evidence: [{ id: 'e1', bounty_id: null, uploaded_by: ME, content: pub('disputes/1.jpg') }],
  });
  expect(rows.map((r: any) => [r.files[0].path, r.files[0].skip])).toEqual([
    [undefined, 'the person who uploaded it is gone'],
    [undefined, 'no conversation or job to file it under'],
  ]);
  expect(rows[0].after(new Map())).toBe(pub('messages/1.jpg'));
});

it('does nothing a second time, and ignores text, phone paths and other sites', () => {
  expect(publicSource(newLink('messages/x/y/a.jpg'))).toBeNull();
  expect(
    planMoves({
      messages: [{ id: 'm', conversation_id: CHAT, sender_id: ME, media_url: newLink('messages/x/y/a.jpg'), attachment_url: 'https://other.example/a.jpg' }],
      evidence: [{ id: 'e', bounty_id: JOB, uploaded_by: ME, content: 'They never showed up' }],
      submissions: [{ id: 's', bounty_id: JOB, hunter_id: ME, proof_items: null }, { id: 's2', bounty_id: JOB, hunter_id: ME, proof_items: 'not json' }],
    })
  ).toEqual([]);
});

describe('deleting the public originals', () => {
  const at = (path: string, bucket = 'bounty-attachments') => ({ bucket, path });

  it('never touches listing photos, files a row still uses, or published proof', () => {
    const objects = [
      at('messages/1.jpg'), at('disputes/9/2.jpg'), at('proofs/3.jpg'), at(`bounties/${JOB}/proofs/4.jpg`),
      at(`bounties/${JOB}/5.jpg`), at('bounties/6.jpg'), at('uploads/7.jpg'), at('messages/in-use.jpg'), at(`bounties/${JOB}/proofs/published.jpg`),
      at('messages/8.jpg', 'attachments'),
    ];
    const gone = removableOriginals({
      objects,
      stillReferenced: new Set(['bounty-attachments/messages/in-use.jpg']),
      published: new Set([`bounties/${JOB}/proofs/published.jpg`]),
    });
    expect(gone.map((o: any) => o.path)).toEqual(['messages/1.jpg', 'disputes/9/2.jpg', 'proofs/3.jpg', `bounties/${JOB}/proofs/4.jpg`]);
  });
});
