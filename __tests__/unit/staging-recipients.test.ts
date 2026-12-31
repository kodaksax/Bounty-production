// Staging must not mail made-up addresses; production must never be affected.
import refs from '../../lib/config/supabase-refs.json'
import { STAGING_PROJECT_REF, isSuppressedRecipient } from '../../supabase/functions/_shared/staging-recipients'

const url = (ref: string) => `https://${ref}.supabase.co`
const STAGING = url(refs.byAppEnv.staging)
const PRODUCTION = url(refs.byAppEnv.production)
const FAKE = ['qa+1@bountyfinder.test', 'a@example.com', 'a@mail.example.com', 'A@EXAMPLE.COM', 'a@test.com', 'a@exampl.com', 'a@x.invalid', 'a@localhost']
const REAL = ['a@gmail.com', 'a@umbc.edu', 'a@bountyfinder.app', 'a@mytest.com', 'a@notexample.com', 'delivered@resend.dev']

test('the pinned ref is the staging project', () => {
  expect(STAGING_PROJECT_REF).toBe(refs.byAppEnv.staging)
})
test.each(FAKE)('staging does not mail %s', (email) => {
  expect(isSuppressedRecipient(STAGING, email)).toBe(true)
})
test.each(REAL)('staging mails %s', (email) => {
  expect(isSuppressedRecipient(STAGING, email)).toBe(false)
})
test.each([...FAKE, ...REAL])('production mails %s', (email) => {
  expect(isSuppressedRecipient(PRODUCTION, email)).toBe(false)
})
test('an unknown project suppresses nothing', () => {
  expect(isSuppressedRecipient(undefined, 'a@example.com')).toBe(false)
  expect(isSuppressedRecipient(`https://evil.test/?${refs.byAppEnv.staging}`, 'a@example.com')).toBe(false)
})
