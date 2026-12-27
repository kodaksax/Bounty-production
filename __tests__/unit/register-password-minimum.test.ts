/** #1177: a direct call to /auth/register is held to the rule the app shows. */
import fs from 'fs';
import path from 'path';
import { PASSWORD_REQUIREMENTS } from '../../lib/utils/password-validation';

const src = fs.readFileSync(path.join(__dirname, '../../supabase/functions/auth/index.ts'), 'utf8');

it('uses the same minimum as the app', () => {
  const server = Number(src.match(/const MIN_PASSWORD_LENGTH = (\d+);/)?.[1]);
  expect(server).toBe(PASSWORD_REQUIREMENTS.minLength);
});

it('checks it before the email lookup, and refuses a password that is not text', () => {
  const check = src.indexOf("if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH)");
  expect(check).toBeGreaterThan(-1);
  expect(check).toBeLessThan(src.indexOf('// Check for existing email'));
  // The first condition short-circuits; a number has no length to compare.
  expect(src).not.toMatch(/password\.length < 6/);
});
