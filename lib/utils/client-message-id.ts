/**
 * A UUID made on the device for a message before it is sent.
 *
 * `messages.id` is a UUID primary key whose default only applies when the
 * insert leaves it out, so the client can choose it. Sending the same id again
 * (a retry after a lost response, an offline-queue replay) then hits the
 * primary key instead of creating a second copy of the message, and the sender
 * can read the row back by that id.
 *
 * The `uuid` package is ESM-only and is not used here so this stays loadable
 * in Jest. crypto.getRandomValues is polyfilled on native by
 * react-native-get-random-values (app/index.tsx).
 */
export function newClientMessageId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();

  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // RFC 4122 version 4, variant 10xx.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
