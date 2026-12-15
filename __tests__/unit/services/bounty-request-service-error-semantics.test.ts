/**
 * bountyRequestService error semantics owned by the read/apply workstream:
 *  - HUN-16: a re-apply that hits the (bounty_id, hunter_id) unique key is
 *    "sent" only when the existing offer is pending or accepted.
 *  - POS-08: a hire conflict keeps the RPC's reason (and status 409), so the
 *    poster isn't told "hasn't been funded yet, try again".
 *  - INF-09: the sequential-fallback rollback reads supabase-js's { error }
 *    instead of assuming a failed update throws.
 */

type Result = { data: any; error: any }

/** Chainable supabase builder whose await (and .single()) resolves `result`. */
function chain(result: Result) {
  const c: any = {}
  for (const m of ['from', 'insert', 'update', 'select', 'eq', 'neq', 'is', 'in', 'order', 'limit']) {
    c[m] = jest.fn(() => c)
  }
  c.single = jest.fn(() => Promise.resolve(result))
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject)
  return c
}

const DUPLICATE = { code: '23505', message: 'duplicate key value violates unique constraint "unique_bounty_user"' }

function loadService(supabaseMock: Record<string, unknown>) {
  const logger = { error: jest.fn(), warning: jest.fn(), info: jest.fn() }
  jest.doMock('../../../lib/utils/error-logger', () => ({ logger }))
  jest.doMock('../../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }))
  jest.doMock('../../../lib/services/role-inference-service', () => ({
    inferRoleFromFirstAction: jest.fn(() => Promise.resolve()),
  }))
  const reportError = jest.fn()
  jest.doMock('../../../lib/services/monitoring', () => ({ reportError }))
  jest.doMock('../../../lib/services/accept-request-edge', () => ({
    invokeAcceptBountyRequest: (requestId: string) =>
      require('../../../lib/supabase').supabase.rpc('fn_accept_bounty_request', { p_request_id: requestId }),
  }))
  jest.doMock('../../../lib/supabase', () => ({ isSupabaseConfigured: true, supabase: supabaseMock }))
  const { bountyRequestService } = require('../../../lib/services/bounty-request-service')
  return { svc: bountyRequestService, logger, reportError }
}

beforeEach(() => {
  jest.resetModules()
  jest.clearAllMocks()
})

describe('create: re-apply after a unique-key conflict (HUN-16)', () => {
  function withExisting(existing: Record<string, unknown>[]) {
    const insert = chain({ data: null, error: DUPLICATE })
    const lookup = chain({ data: existing, error: null })
    let call = 0
    return loadService({
      from: jest.fn(() => (call++ === 0 ? insert : lookup)),
      auth: { getSession: jest.fn() },
    })
  }

  const request = { bounty_id: 'b1', hunter_id: 'h1', poster_id: 'p1', status: 'pending', message: null }

  it.each(['pending', 'accepted'])('an existing %s offer is the same offer: success', async (status) => {
    const { svc } = withExisting([{ id: 'r1', bounty_id: 'b1', hunter_id: 'h1', status }])
    await expect(svc.create(request)).resolves.toEqual({
      success: true,
      request: expect.objectContaining({ id: 'r1', status }),
    })
  })

  it('an existing offer that was turned down is not "sent"', async () => {
    const { svc } = withExisting([{ id: 'r1', bounty_id: 'b1', hunter_id: 'h1', status: 'rejected' }])
    const { APPLICATION_CLOSED_CODE } = require('../../../lib/utils/apply-failure')
    const result = await svc.create(request)
    expect(result.success).toBe(false)
    expect(result.code).toBe(APPLICATION_CLOSED_CODE)
    expect(result.error).toMatch(/wasn't chosen/)
  })
})

describe('create: a refused insert keeps its Postgres code', () => {
  it('a row-level security refusal returns code 42501', async () => {
    jest.doMock('../../../lib/services/auth-profile-service', () => ({
      authProfileService: { getCurrentProfile: () => ({ account_status: 'active' }) },
    }))
    const { svc } = loadService({
      from: jest.fn(() =>
        chain({
          data: null,
          error: { code: '42501', message: 'new row violates row-level security policy for table "bounty_requests"' },
        })
      ),
      auth: { getSession: jest.fn() },
    })
    const result = await svc.create({ bounty_id: 'b1', hunter_id: 'h1', poster_id: 'p1', status: 'pending', message: null })
    expect(result).toMatchObject({ success: false, code: '42501' })
  })
})

describe('acceptRequest conflict keeps the RPC reason (POS-08)', () => {
  it.each([
    ['bounty_not_open', 'state_conflict'],
    ['request_not_pending', 'state_conflict'],
  ])('%s → 409 with the reason in the message and on the error', async (reason, classified) => {
    const { svc } = loadService({
      rpc: jest.fn().mockResolvedValue({ data: null, error: { message: reason, code: 'P0001' } }),
      from: jest.fn(() => chain({ data: null, error: null })),
    })
    const err = await svc.acceptRequest('r1').catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 409, reason })
    expect((err as Error).message).toContain(reason)
    const { classifyAcceptFundingError } = require('../../../lib/services/bounty-funding-service')
    expect(classifyAcceptFundingError(err)).toBe(classified)
  })
})

describe('acceptRequest sequential fallback rollback (INF-09)', () => {
  it('a rollback that comes back as { error } is logged and reported, not lost', async () => {
    const rollbackError = { message: 'permission denied for table bounty_requests', code: '42501' }
    const bountyUpdate = chain({ data: [], error: null }) // bounty no longer open → roll back
    const rollback = chain({ data: null, error: rollbackError })
    const { svc, logger, reportError } = loadService({
      rpc: jest.fn().mockResolvedValue({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function fn_accept_bounty_request' },
      }),
      from: jest.fn((table: string) => (table === 'bounties' ? bountyUpdate : rollback)),
    })
    jest.spyOn(svc, 'getById').mockResolvedValue(null)
    jest.spyOn(svc, 'updateStatus').mockResolvedValue({ id: 'r1', bounty_id: 'b1', hunter_id: 'h1' })

    await expect(svc.acceptRequest('r1')).resolves.toBeNull()

    expect(rollback.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }))
    expect(logger.error).toHaveBeenCalledWith(
      'Fallback: rollback of request status failed',
      expect.objectContaining({ requestId: 'r1', context: 'bounty_not_open', error: rollbackError })
    )
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AppError', operation: 'accept_request.fallback_rollback' })
    )
  })
})
