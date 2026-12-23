/**
 * #1217: on web the chat composer's multiline TextInput became a <textarea>
 * with the browser's default two rows, so the bottom-aligned paperclip, emoji
 * and send buttons sat under the placeholder. The composers pass one row on
 * web; native gets nothing new.
 */
function load(os: string) {
  let value: unknown;
  jest.isolateModules(() => {
    jest.doMock('react-native', () => ({ Platform: { OS: os } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    value = require('../../../lib/web/composer-input').COMPOSER_WEB_ROWS;
  });
  jest.dontMock('react-native');
  return value;
}

it('is one row on web', () => {
  expect(load('web')).toEqual({ rows: 1 });
});

it.each(['ios', 'android'])('adds nothing on %s', (os) => {
  expect(load(os)).toEqual({});
});

it.each(['app/tabs/full-chat-detail-screen.tsx', 'app/tabs/chat-detail-screen.tsx'])(
  '%s passes it to the composer input',
  (file) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '../../..', file), 'utf8');
    const input = src.slice(src.indexOf('accessibilityLabel="Message input field"') - 600, src.indexOf('accessibilityLabel="Message input field"'));
    expect(input).toContain('{...COMPOSER_WEB_ROWS}');
  }
);
