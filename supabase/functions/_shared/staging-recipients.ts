// Staging sends real email through the same verified domain (bountyfinder.app)
// as production, but most of its accounts have made-up addresses. Mailing
// those bounces, and bounces hurt the delivery of real customers' emails. So
// on the staging project only, addresses that cannot be a real inbox are not
// mailed. Everywhere else this never suppresses anything.
//
// No imports, so jest can exercise it directly. The ref is pinned to
// lib/config/supabase-refs.json by __tests__/unit/staging-recipients.test.ts.

export const STAGING_PROJECT_REF = 'gwumwpoomwvkjyibdmpj'

// Reserved for tests (RFC 2606 / 6761), so no real inbox can be under them.
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost']
// Reserved, or used for made-up accounts on staging.
const FAKE_DOMAINS = ['example.com', 'example.org', 'example.net', 'test.com', 'exampl.com']

export function isStagingProject(supabaseUrl: string | null | undefined): boolean {
  try {
    return new URL(supabaseUrl ?? '').hostname === `${STAGING_PROJECT_REF}.supabase.co`
  } catch {
    return false
  }
}

/** True when this email must not be handed to the provider (staging only). */
export function isSuppressedRecipient(supabaseUrl: string | null | undefined, email: string): boolean {
  if (!isStagingProject(supabaseUrl)) return false
  const domain = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '')
  if (RESERVED_TLDS.includes(domain.slice(domain.lastIndexOf('.') + 1))) return true
  return FAKE_DOMAINS.some((fake) => domain === fake || domain.endsWith(`.${fake}`))
}
