import {
  isTargetingOutbox, NEARBY_EMAIL_COOLDOWN_MS, processTargetingOutbox, TARGETING_STOP_AFTER_MS,
} from '../../supabase/functions/process-notification/targeting-delivery'
import { extractInvalidTokens } from '../../supabase/functions/process-notification/push-receipts'

function fixture(hunters = ['hunter-a', 'hunter-b']) {
  const row = { id: 'outbox', title: 'Nearby', body: 'New work', data: {
    type: 'bounty_nearby', targeting_version: 1, bountyId: 'bounty', stage: 1,
  } }
  const states = new Map<string, { state: string; claim?: string }>()
  for (const hunter of hunters) {
    for (const channel of ['push', 'in_app', 'email']) states.set(`${hunter}:${channel}`, { state: 'pending' })
  }
  const tables: Record<string, any> = {
    bounties: { id: 'bounty', status: 'open', is_test: false, poster_id: 'poster' },
    profiles: hunters.map(id => ({
      id, account_status: 'active', deleted_at: null, quiet_hours_start: null, quiet_hours_end: null,
    })),
    notification_channel_preferences: hunters.map(user_id => ({ user_id, channel: 'email', enabled: false })),
    bounty_requests: [],
    bounty_requirements: [],
    hunter_capabilities: [],
    push_tokens: [{ token: 'ExpoPushToken[one]' }],
    bounty_targeting_deliveries: [],
  }
  const filters: [string, string, string, unknown][] = []
  const insert = jest.fn(async () => ({ error: null }))
  const prune = jest.fn()
  const events: { event: string; distinct_id: string; properties: Record<string, unknown> }[] = []
  const errors: Record<string, any> = {}
  const attemptIds = new Set<string>()
  const finalizedAttempts = new Set<string>()
  let outboxStatus = 'pending'
  let finishCount = 0
  let allowed = true
  let quiet = false
  let qualificationMatchingEnabled = false
  const admin = {
    from(table: string) {
      const query: any = {
        select: () => query, eq: () => query,
        in: (column: string, value: unknown) => { filters.push([table, 'in', column, value]); return query },
        gte: (column: string, value: unknown) => { filters.push([table, 'gte', column, value]); return query },
        maybeSingle: async () => ({ data: tables[table], error: errors[table] ?? null }),
        then(resolve: any) { return Promise.resolve({ data: tables[table], error: errors[table] ?? null }).then(resolve) },
        insert,
        delete() {
          return { in: async (_column: string, tokens: string[]) => {
            prune(tokens)
            return { error: null }
          } }
        },
      }
      return query
    },
    rpc: jest.fn(async (name: string, args: any) => {
      if (name === 'fn_bounty_distribution_gate') return { data: { allowed }, error: null }
      const key = `${args.p_hunter_id}:${args.p_channel}`
      const entry = states.get(key)!
      if (name === 'fn_claim_bounty_targeting_delivery') {
        attemptIds.add(args.p_attempt_id)
        const claimed = ['pending', 'failed'].includes(entry.state)
        if (claimed) states.set(key, { state: 'processing', claim: args.p_claim_id })
        return { data: claimed, error: null }
      }
      if (name === 'fn_ack_bounty_targeting_delivery') {
        const owns = entry.state === 'processing' && entry.claim === args.p_claim_id
        if (owns) states.set(key, { ...entry, state: args.p_state })
        return { data: owns, error: null }
      }
      if (name === 'fn_finish_bounty_targeting_outbox') {
        if (outboxStatus === 'sent') return { data: true, error: null }
        const retry = [...states.values()].some(s => ['pending', 'failed', 'processing'].includes(s.state))
        if ([...states.values()].some(s => s.state === 'processing')) return { data: false, error: null }
        const unfinalized = new Set([...attemptIds, args.p_attempt_id])
        const newAttempts = [...unfinalized].filter(id => !finalizedAttempts.has(id))
        if (newAttempts.length === 0) return { data: false, error: null }
        newAttempts.forEach(id => finalizedAttempts.add(id))
        finishCount += 1
        outboxStatus = retry ? 'failed' : 'sent'
        return { data: !retry, error: null }
      }
      throw new Error(`Unexpected RPC ${name}`)
    }),
  }
  const fetcher = jest.fn(async (_url?: unknown) => ({
    ok: true, json: async () => ({ data: [{ status: 'ok', id: 'ticket' }] }),
  } as Response))
  let claim = 0
  let clock = Date.parse('2026-12-23T15:08:00Z')
  const run = () => processTargetingOutbox({
    admin, row, recipients: [...hunters, hunters[0]],
    supabaseUrl: 'https://example.invalid', serviceRoleKey: 'test-only',
    fetcher, newClaimId: () => String(++claim), isValidToken: token => typeof token === 'string',
    isQuiet: () => quiet,
    qualificationMatchingEnabled,
    invalidTokens: extractInvalidTokens,
    now: () => clock,
    emitEvent: event => events.push(event),
  })
  const finish = (attemptId: string) => admin.rpc('fn_finish_bounty_targeting_outbox', {
    p_outbox_id: row.id, p_attempt_id: attemptId,
  })
  return { run, states, tables, errors, fetcher, insert, admin, prune, events,
    attemptIds, finish, filters, getFinishCount: () => finishCount, getOutboxStatus: () => outboxStatus,
    advance: (ms: number) => { clock += ms },
    setAllowed: (value: boolean) => { allowed = value },
    setQuiet: (value: boolean) => { quiet = value },
    setQualificationMatchingEnabled: (value: boolean) => { qualificationMatchingEnabled = value },
  }
}

describe('new bounty-nearby durable delivery claims', () => {
  it('does not intercept legacy or unrelated notification types', () => {
    expect(isTargetingOutbox({ data: { type: 'payment', targeting_version: 1 } })).toBe(false)
    expect(isTargetingOutbox({ data: { type: 'bounty_nearby' } })).toBe(false)
    expect(isTargetingOutbox({ data: { type: 'bounty_nearby', targeting_version: 1 } })).toBe(true)
  })

  it('concurrent workers send once per recipient, then retries send nothing', async () => {
    const f = fixture()
    await Promise.all([f.run(), f.run()])
    expect(f.fetcher).toHaveBeenCalledTimes(2)
    expect(f.insert).toHaveBeenCalledTimes(2)
    expect(f.getFinishCount()).toBe(1)
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
    expect(f.insert).toHaveBeenCalledTimes(2)
  })

  it('counts concurrent finalizers for a failed outbox only once per attempt', async () => {
    const f = fixture()
    f.fetcher.mockResolvedValueOnce({
      ok: false, status: 429, json: async () => ({ errors: [{ code: 'TOO_MANY_REQUESTS' }] }),
    } as Response)
    await f.run()
    expect(f.states.get('hunter-a:push')?.state).toBe('failed')
    const attemptId = [...f.attemptIds][0]
    const count = f.getFinishCount()
    await Promise.all([f.finish(attemptId), f.finish(attemptId)])
    expect(f.getFinishCount()).toBe(count)
    expect(f.getOutboxStatus()).toBe('failed')
  })

  it('keeps concurrent finalization of an already-sent outbox idempotent', async () => {
    const f = fixture()
    await f.run()
    const attemptId = [...f.attemptIds][0]
    const count = f.getFinishCount()
    const results = await Promise.all([f.finish(attemptId), f.finish(attemptId)])
    expect(results).toEqual([{ data: true, error: null }, { data: true, error: null }])
    expect(f.getFinishCount()).toBe(count)
  })

  it('retries only explicitly rejected recipients, not accepted pushes or in-app entries', async () => {
    const f = fixture()
    f.fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ status: 'error' }] }) } as Response)
    expect((await f.run()).ok).toBe(false)
    expect(f.states.get('hunter-a:push')?.state).toBe('failed')
    expect(f.states.get('hunter-b:push')?.state).toBe('accepted')
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(3)
    expect(f.insert).toHaveBeenCalledTimes(2)
  })

  it.each(['40001', '40P01'])('retries an in-app insert rolled back with SQLSTATE %s', async code => {
    const f = fixture()
    f.insert.mockResolvedValueOnce({ error: { code } })
    await f.run()
    expect(f.states.get('hunter-a:in_app')?.state).toBe('failed')
    expect(f.states.get('hunter-b:in_app')?.state).toBe('accepted')
    await f.run()
    expect(f.insert).toHaveBeenCalledTimes(3)
    expect(f.states.get('hunter-a:in_app')?.state).toBe('accepted')
  })

  it('keeps ambiguous in-app insert errors terminal unknown', async () => {
    const f = fixture()
    f.insert.mockResolvedValueOnce({ error: { code: '08006' } })
    await f.run()
    expect(f.states.get('hunter-a:in_app')?.state).toBe('unknown')
    await f.run()
    expect(f.insert).toHaveBeenCalledTimes(2)
  })

  it('retries an HTTP 429 rejection without resending already accepted recipients', async () => {
    const f = fixture()
    f.fetcher.mockResolvedValueOnce({
      ok: false, status: 429, json: async () => ({ errors: [{ code: 'TOO_MANY_REQUESTS' }] }),
    } as Response)
    expect((await f.run()).ok).toBe(false)
    expect(f.states.get('hunter-a:push')?.state).toBe('failed')
    expect(f.states.get('hunter-b:push')?.state).toBe('accepted')
    expect((await f.run()).ok).toBe(true)
    expect(f.fetcher).toHaveBeenCalledTimes(3)
    expect(f.insert).toHaveBeenCalledTimes(2)
    expect(f.states.get('hunter-a:push')?.state).toBe('accepted')
  })

  it('keeps HTTP 5xx outcomes terminal unknown rather than treating them as request rejections', async () => {
    const f = fixture()
    f.fetcher.mockResolvedValueOnce({ ok: false, status: 503, json: async () => null } as Response)
    await f.run()
    expect(f.states.get('hunter-a:push')?.state).toBe('unknown')
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
  })

  it('never retries acknowledged recipients when another device ticket was rejected', async () => {
    const f = fixture()
    f.tables.push_tokens = [{ token: 'ExpoPushToken[one]' }, { token: 'ExpoPushToken[two]' }]
    f.fetcher.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ status: 'ok', id: 'accepted-device' }, { status: 'error' }] }),
    } as Response)
    await f.run()
    expect(f.states.get('hunter-a:push')?.state).toBe('accepted')
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not resend a push after a lost provider response', async () => {
    const f = fixture()
    f.fetcher.mockRejectedValueOnce(new Error('Connection lost'))
    await f.run()
    expect(f.states.get('hunter-a:push')?.state).toBe('unknown')
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not claim malformed/unknown provider success as acceptance', async () => {
    const f = fixture()
    f.fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [{}] }) } as Response)
    const result = await f.run()
    expect(result.acceptedPushRecipients).toBe(0)
    expect(f.states.get('hunter-a:push')?.state).toBe('unknown')
  })

  it.each(['is_test', 'closed', 'gate'])('suppresses %s bounties before any delivery', async reason => {
    const f = fixture()
    if (reason === 'is_test') f.tables.bounties.is_test = true
    if (reason === 'closed') f.tables.bounties.status = 'completed'
    if (reason === 'gate') f.setAllowed(false)
    await f.run()
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.insert).not.toHaveBeenCalled()
  })

  it('excludes deleted/inactive users, posters and existing applicants', async () => {
    const f = fixture()
    f.tables.profiles[0].deleted_at = '2026-10-14'
    f.tables.profiles[1].account_status = 'suspended'
    await f.run()
    expect(f.fetcher).not.toHaveBeenCalled()
    const poster = fixture()
    poster.tables.bounties.poster_id = 'hunter-a'
    poster.tables.bounty_requests = [{ hunter_id: 'hunter-b' }]
    await poster.run()
    expect(poster.insert).not.toHaveBeenCalled()
  })

  it('honors channel opt-outs and fails closed when preferences cannot be fetched', async () => {
    const f = fixture()
    f.tables.notification_channel_preferences.push({ user_id: 'hunter-a', channel: 'push', enabled: false })
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(1)
    const broken = fixture()
    broken.errors.notification_channel_preferences = { message: 'Lookup failed' }
    await expect(broken.run()).rejects.toThrow('eligibility lookup failed')
    expect(broken.fetcher).not.toHaveBeenCalled()
    expect(broken.states.get('hunter-a:push')?.state).toBe('pending')
  })

  it('allows retries after token lookup failure before the provider was contacted', async () => {
    const f = fixture()
    f.errors.push_tokens = { message: 'Lookup failed' }
    await f.run()
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.states.get('hunter-a:push')?.state).toBe('failed')
    delete f.errors.push_tokens
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
    expect(f.insert).toHaveBeenCalledTimes(2)
  })

  it('honors quiet hours without blocking in-app notifications', async () => {
    const f = fixture()
    f.setQuiet(true)
    await f.run()
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.insert).toHaveBeenCalledTimes(2)
    expect(f.states.get('hunter-a:push')?.state).toBe('suppressed')
  })

  it('keeps qualification matching disabled unless the worker rollout flag is enabled', async () => {
    const f = fixture()
    f.tables.bounty_requirements = [{
      taxonomy_version: 1, task_id: 'organize_items', term_id: 'organization', importance: 'required',
    }]
    await f.run()
    expect(f.insert).toHaveBeenCalledTimes(2)
    expect(f.fetcher).toHaveBeenCalledTimes(2)
  })

  it('targets only hunters declaring every required term and emits aggregate-safe explanations', async () => {
    const f = fixture()
    f.setQualificationMatchingEnabled(true)
    f.tables.bounty_requirements = [
      { taxonomy_version: 1, task_id: 'organize_items', term_id: 'organization', importance: 'required' },
      { taxonomy_version: 1, task_id: 'organize_items', term_id: 'storage_bins', importance: 'preferred' },
    ]
    f.tables.hunter_capabilities = [
      {
        owner_id: 'hunter-a', taxonomy_version: 1, task_id: 'organize_items',
        term_id: 'organization', provenance: 'self_reported',
      },
      {
        owner_id: 'hunter-b', taxonomy_version: 1, task_id: 'organize_items',
        term_id: 'storage_bins', provenance: 'self_reported',
      },
    ]
    await f.run()
    expect(f.insert).toHaveBeenCalledTimes(1)
    expect(f.states.get('hunter-a:in_app')?.state).toBe('accepted')
    expect(f.states.get('hunter-b:in_app')?.state).toBe('suppressed')
    const matches = f.events.filter(e => e.event === 'qualification_match_evaluated')
    expect(matches).toHaveLength(2)
    expect(matches.find(e => e.distinct_id === 'hunter-a')?.properties).toMatchObject({
      eligible: true, matched_required_count: 1, evidence_basis: 'self_reported',
    })
    expect(matches.find(e => e.distinct_id === 'hunter-b')?.properties).toMatchObject({
      eligible: false, missing_required_count: 1,
    })
    expect(JSON.stringify(matches)).not.toContain('organization')
    expect(JSON.stringify(matches)).not.toContain('storage_bins')
  })

  it('fails closed before delivery when enabled qualification data cannot be read', async () => {
    const f = fixture()
    f.setQualificationMatchingEnabled(true)
    f.tables.bounty_requirements = [{
      taxonomy_version: 1, task_id: 'organize_items', term_id: 'organization', importance: 'required',
    }]
    f.errors.hunter_capabilities = { message: 'Lookup failed' }
    await expect(f.run()).rejects.toThrow('capability lookup failed')
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.insert).not.toHaveBeenCalled()
  })

  it('acknowledges email per recipient and does not repeat it on retries', async () => {
    const f = fixture()
    f.tables.notification_channel_preferences = []
    f.fetcher.mockImplementation(async (url: any) => ({
      ok: true,
      json: async () => String(url).includes('send-notification-email')
        ? { sent: 1 } : { data: [{ status: 'ok', id: 'ticket' }] },
    } as Response))
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(4)
    await f.run()
    expect(f.fetcher).toHaveBeenCalledTimes(4)
    expect(f.states.get('hunter-a:email')?.state).toBe('accepted')
  })

  it('emails a hunter about nearby jobs at most once an hour, and still sends in-app and push', async () => {
    const f = fixture()
    f.tables.notification_channel_preferences = []
    f.tables.bounty_targeting_deliveries = [{ hunter_id: 'hunter-a' }]
    f.fetcher.mockImplementation(async (url: any) => ({
      ok: true,
      json: async () => String(url).includes('send-notification-email')
        ? { sent: 1 } : { data: [{ status: 'ok', id: 'ticket' }] },
    } as Response))
    expect((await f.run()).ok).toBe(true)
    expect(f.states.get('hunter-a:email')?.state).toBe('suppressed')
    expect(f.states.get('hunter-a:push')?.state).toBe('accepted')
    expect(f.states.get('hunter-a:in_app')?.state).toBe('accepted')
    expect(f.states.get('hunter-b:email')?.state).toBe('accepted')
    const emailed = f.fetcher.mock.calls.filter(([url]: any[]) => String(url).includes('send-notification-email'))
    expect(emailed).toHaveLength(1)
    const generated = f.events.find(e => e.event === 'notification_generated' && e.distinct_id === 'hunter-a')
    expect(generated?.properties.channels).toEqual(['in_app', 'push'])
    // Lost answers count as sent, refused or skipped emails do not.
    expect(f.filters).toContainEqual(
      ['bounty_targeting_deliveries', 'in', 'state', ['processing', 'accepted', 'unknown']])
    expect(f.filters).toContainEqual(['bounty_targeting_deliveries', 'gte', 'attempted_at',
      new Date(Date.parse('2026-12-23T15:08:00Z') - NEARBY_EMAIL_COOLDOWN_MS).toISOString()])
  })

  it('sends nothing, and can be retried, when recent emails cannot be looked up', async () => {
    const f = fixture()
    f.errors.bounty_targeting_deliveries = { message: 'Lookup failed' }
    await expect(f.run()).rejects.toThrow('eligibility lookup failed')
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.states.get('hunter-a:email')?.state).toBe('pending')
  })

  describe('a long list of people (#1194)', () => {
    const thirty = Array.from({ length: 30 }, (_, i) => `hunter-${String(i).padStart(2, '0')}`)
    const isEmail = (url: unknown) => String(url).includes('send-notification-email')

    /** Each provider call takes a turn of the event loop, and the busiest moment is recorded. */
    function slowProviders(f: ReturnType<typeof fixture>, onCall: (url: unknown) => void = () => {}) {
      const busy = { push: 0, email: 0 }
      const most = { push: 0, email: 0 }
      const order: string[] = []
      f.fetcher.mockImplementation(async (url: any) => {
        const kind = isEmail(url) ? 'email' : 'push'
        order.push(kind)
        busy[kind]++
        most[kind] = Math.max(most[kind], busy[kind])
        onCall(url)
        await new Promise(resolve => setImmediate(resolve))
        busy[kind]--
        return {
          ok: true,
          json: async () => kind === 'email' ? { sent: 1 } : { data: [{ status: 'ok', id: 'ticket' }] },
        } as Response
      })
      return { most, order }
    }

    it('tells several people at once, each exactly once, with emails after everybody was pushed', async () => {
      const f = fixture(thirty)
      f.tables.notification_channel_preferences = []
      const { most, order } = slowProviders(f)
      expect(await f.run()).toEqual({ ok: true, acceptedPushRecipients: 30 })
      expect(most).toEqual({ push: 6, email: 2 })
      expect(order).toEqual([...Array(30).fill('push'), ...Array(30).fill('email')])
      expect(f.insert).toHaveBeenCalledTimes(30)
      expect([...f.states.values()].every(s => s.state === 'accepted')).toBe(true)
    })

    it('stops starting people when time runs out, cuts nobody off, and finishes the rest next time', async () => {
      const f = fixture(thirty)
      f.tables.notification_channel_preferences = []
      let calls = 0
      slowProviders(f, () => { if (++calls === 8) f.advance(TARGETING_STOP_AFTER_MS) })
      expect((await f.run()).ok).toBe(false)
      const states = () => [...f.states.values()].map(s => s.state)
      expect(states()).not.toContain('processing')
      expect(states()).toContain('pending')
      // Not a used-up attempt: the row is left for the drain.
      expect(f.getFinishCount()).toBe(0)
      expect(f.getOutboxStatus()).toBe('pending')

      expect((await f.run()).ok).toBe(true)
      expect(states().every(s => s === 'accepted')).toBe(true)
      expect(f.fetcher).toHaveBeenCalledTimes(60)
      expect(f.insert).toHaveBeenCalledTimes(30)
    })

    it('starts nobody new after a database failure, and finishes the people in hand', async () => {
      const f = fixture(thirty)
      slowProviders(f)
      const rpc = f.admin.rpc.getMockImplementation()!
      let failed = false
      f.admin.rpc.mockImplementation(async (name: string, args: any) => {
        if (!failed && name === 'fn_claim_bounty_targeting_delivery' && args.p_hunter_id === 'hunter-02') {
          failed = true
          return { data: null, error: { message: 'Connection lost' } } as any
        }
        return rpc(name, args)
      })
      await expect(f.run()).rejects.toThrow('channel claim failed')
      expect(f.insert).toHaveBeenCalledTimes(5)
      expect([...f.states.values()].map(s => s.state)).not.toContain('processing')
    })
  })

  it('uses the existing distribution gate RPC contract', async () => {
    const f = fixture()
    await f.run()
    expect(f.admin.rpc).toHaveBeenCalledWith('fn_bounty_distribution_gate', {
      p_bounty_id: 'bounty', p_path: 'targeting', p_stage: 1, p_require_credibility: false,
    })
  })

  it('prunes only permanently invalid tokens using the existing ticket classifier', async () => {
    const f = fixture()
    f.tables.push_tokens = [{ token: 'ExpoPushToken[dead]' }, { token: 'ExpoPushToken[healthy]' }]
    f.fetcher.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [
        { status: 'error', details: { error: 'DeviceNotRegistered' } },
        { status: 'error', details: { error: 'InvalidCredentials' } },
      ] }),
    } as Response)
    await f.run()
    expect(f.prune).toHaveBeenCalledWith(['ExpoPushToken[dead]'])
    expect(f.prune).not.toHaveBeenCalledWith(expect.arrayContaining(['ExpoPushToken[healthy]']))
  })

  it('preserves coarse events without equating provider acceptance to device delivery', async () => {
    const f = fixture()
    await f.run()
    expect(f.events.filter(e => e.event === 'notification_generated')).toHaveLength(2)
    const sent = f.events.find(e => e.event === 'notification_sent' && e.properties.channel === 'push')
    expect(sent?.properties.delivery_basis).toBe('provider_accepted')
    expect(sent?.properties.device_delivery_confirmed).toBe(false)
    const count = f.events.length
    await f.run()
    expect(f.events).toHaveLength(count)
  })
})
