/**
 * Postings screen top-up (PAY-06).
 *
 * The deposit hook (hooks/use-wallet-deposit settleDeposit) already credits
 * the local wallet and persists the top-up before AddMoneyScreen calls
 * onAddMoney. The postings screen then called deposit(amount) again: a
 * second local credit, persisted, and protected from correction by the
 * wallet's optimistic-balance guard for five minutes. It now only re-reads
 * the server balance, as the Wallet tab does.
 *
 * Rendering the whole postings screen needs most of the app; this pins the
 * handler's source instead.
 */
import * as fs from 'fs';
import * as path from 'path';

const source = fs
  .readFileSync(path.join(__dirname, '../../app/tabs/postings-screen.tsx'), 'utf8')
  .replace(/\r\n/g, '\n');

function addMoneyHandler(): string {
  const start = source.indexOf('<AddMoneyScreen');
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('/>', start);
  return source.slice(start, end);
}

test('onAddMoney does not credit the wallet a second time', () => {
  const handler = addMoneyHandler();
  expect(handler).not.toMatch(/\bdeposit\(/);
  expect(handler).toContain('refreshFromApi(walletSession.access_token, { silent: true })');
});

test('the screen no longer takes deposit from the wallet at all', () => {
  expect(source).not.toMatch(/const \{[^}]*\bdeposit\b[^}]*\} = useWallet\(\)/);
});
