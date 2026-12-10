// OPS-03: every stored proof list was a JSON string inside a jsonb column, so
// the admin screen showed "PROOF (0)" for work that had photos.
import { normalizeProofItems } from '../../lib/admin/proof-items';

const photo = {
  id: 'p1',
  type: 'image',
  name: 'done.jpg',
  uri: 'file:///var/mobile/cache/done.jpg',
  url: 'https://cdn.example.com/done.jpg',
};
const shown = [{ label: 'done.jpg', url: photo.url }];

describe('normalizeProofItems', () => {
  test.each([
    ['a JSON string of an array', JSON.stringify([photo])],
    ['an array', [photo]],
    ['a single item object', photo],
    ['an items wrapper', { items: [photo] }],
    ['a JSON string of an object', JSON.stringify(photo)],
    ['a JSON string of a wrapper', JSON.stringify({ items: [photo] })],
  ])('renders %s', (_name, raw) => {
    expect(normalizeProofItems(raw)).toEqual(shown);
  });

  test('an item that only exists on the device is not uploaded and not a link', () => {
    const local = { id: 'p2', type: 'image', name: 'local.jpg', uri: 'file:///cache/local.jpg' };
    const expected = [{ label: 'local.jpg', notUploaded: true }];
    expect(normalizeProofItems([local])).toEqual(expected);
    expect(normalizeProofItems([{ ...local, url: local.uri }])).toEqual(expected);
  });

  test('bare strings: a web address opens, a file path does not', () => {
    expect(normalizeProofItems(['https://x.test/a.png', 'file:///cache/b.png'])).toEqual([
      { label: 'https://x.test/a.png', url: 'https://x.test/a.png' },
      { label: 'b.png', notUploaded: true },
    ]);
  });

  test('accepts remoteUri from the upload hook', () => {
    const item = { name: 'a.pdf', remoteUri: 'https://x.test/a.pdf', uri: 'file:///a.pdf' };
    expect(normalizeProofItems([item])).toEqual([{ label: 'a.pdf', url: item.remoteUri }]);
  });

  test.each([null, undefined, '', '[]', [], {}])('%p is no proof', (raw) => {
    expect(normalizeProofItems(raw)).toEqual([]);
  });

  test('stored data that cannot be read is not reported as no proof', () => {
    expect(normalizeProofItems('[{"name":')).toEqual([{ label: "Couldn't read this proof" }]);
  });
});
