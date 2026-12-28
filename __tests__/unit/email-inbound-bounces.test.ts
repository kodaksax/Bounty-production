// Permanent email bounces become a support case (#1272, #1236).
import { permanentBounceAddresses, recordPermanentBounces } from '../../supabase/functions/email-inbound/logic'

const bounced = (to: unknown, type = 'Permanent') => ({
  type: 'email.bounced',
  data: { email_id: 'em_1', to, bounce: { type, subType: 'General', message: 'no such mailbox' } },
})

/** The two reads the function makes, over plain arrays. */
function fakeAdmin(opts: { profiles?: { id: string; email: string }[]; cases?: string[]; profileError?: boolean }) {
  const patterns: string[] = []
  const admin = {
    from: (table: string) =>
      table === 'profiles'
        ? {
            select: () => ({
              ilike: (_column: string, pattern: string) => {
                patterns.push(pattern)
                return {
                  limit: async () =>
                    opts.profileError ? { data: null, error: { code: '57014' } } : { data: opts.profiles ?? [], error: null },
                }
              },
            }),
          }
        : {
            select: () => ({
              eq: (_column: string, key: string) => ({
                maybeSingle: async () => ({ data: opts.cases?.includes(key) ? { id: 'case-0' } : null }),
              }),
            }),
          },
  }
  return { admin, patterns }
}

describe('permanentBounceAddresses', () => {
  test('reads the address of a permanent bounce, lower-cased and once', () => {
    expect(permanentBounceAddresses(bounced(['Ana <Ana@Gmial.com>', 'ana@gmial.com']))).toEqual(['ana@gmial.com'])
    expect(permanentBounceAddresses(bounced('ana@gmial.com'))).toEqual(['ana@gmial.com'])
  })

  test('ignores temporary bounces, other events and odd payloads', () => {
    expect(permanentBounceAddresses(bounced(['ana@gmail.com'], 'Transient'))).toEqual([])
    expect(permanentBounceAddresses({ type: 'email.delivered', data: { to: ['ana@gmail.com'] } })).toEqual([])
    expect(permanentBounceAddresses({ type: 'email.bounced' })).toEqual([])
    expect(permanentBounceAddresses(bounced([null, 7]))).toEqual([])
  })
})

describe('recordPermanentBounces', () => {
  test('opens one case for the account that uses the address', async () => {
    const { admin } = fakeAdmin({ profiles: [{ id: 'user-1', email: 'Ana@gmial.com' }] })
    const openCase = jest.fn(async () => ({ id: 'case-1', created: true }))
    await expect(recordPermanentBounces(admin, openCase, bounced(['ana@gmial.com']))).resolves.toEqual({ ok: true, opened: 1 })
    expect(openCase).toHaveBeenCalledTimes(1)
    expect(openCase).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'email_bounced', posterId: 'user-1', dedupeKey: 'email_bounced:user-1:ana@gmial.com' })
    )
  })

  test('an underscore in the address does not match somebody else', async () => {
    const { admin, patterns } = fakeAdmin({ profiles: [{ id: 'user-2', email: 'anaxb@gmail.com' }] })
    const openCase = jest.fn(async () => ({ id: 'case-1', created: true }))
    await expect(recordPermanentBounces(admin, openCase, bounced(['ana_b@gmail.com']))).resolves.toEqual({ ok: true, opened: 0 })
    expect(patterns).toEqual(['ana\\_b@gmail.com'])
    expect(openCase).not.toHaveBeenCalled()
  })

  test('nobody has the address, or it already has a case (even a resolved one): nothing to retry', async () => {
    const openCase = jest.fn(async () => ({ id: 'case-1', created: true }))
    await expect(recordPermanentBounces(fakeAdmin({}).admin, openCase, bounced(['x@y.com']))).resolves.toEqual({ ok: true, opened: 0 })
    const known = fakeAdmin({ profiles: [{ id: 'user-1', email: 'x@y.com' }], cases: ['email_bounced:user-1:x@y.com'] })
    await expect(recordPermanentBounces(known.admin, openCase, bounced(['x@y.com']))).resolves.toEqual({ ok: true, opened: 0 })
    expect(openCase).not.toHaveBeenCalled()
  })

  test('asks for a retry when the lookup or the case fails', async () => {
    const failing = jest.fn(async () => ({ id: null, created: false }))
    const found = fakeAdmin({ profiles: [{ id: 'user-1', email: 'x@y.com' }] })
    await expect(recordPermanentBounces(found.admin, failing, bounced(['x@y.com']))).resolves.toEqual({ ok: false, opened: 0 })
    await expect(
      recordPermanentBounces(fakeAdmin({ profileError: true }).admin, failing, bounced(['x@y.com']))
    ).resolves.toEqual({ ok: false, opened: 0 })
  })
})
