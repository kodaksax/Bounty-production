import {
  buildFallbackEmail,
  buildHunterClosedEmail,
  buildHunterDigestEmail,
  buildPosterFallbackEmail,
  describeTicketError,
  fallbackDedupeKey,
  fallbackNeedsBounty,
  isEmailFallbackType,
  isEmailSuppressedType,
  isLegacyOptedOut,
  isPosterFallbackType,
  replyExpectation,
  selectFallbackCandidates,
  type FallbackPushOutcome,
  truncateMessage,
} from '../../supabase/functions/process-notification/email-fallback'

describe('isPosterFallbackType', () => {
  test('only the new-application notice falls back to email for posters', () => {
    expect(isPosterFallbackType('application')).toBe(true)
    // SBA-04: reminders are push/in-app only.
    expect(isPosterFallbackType('application_pending_reminder')).toBe(false)
    expect(isPosterFallbackType('bounty_nearby')).toBe(false)
    expect(isPosterFallbackType('message')).toBe(false)
    expect(isPosterFallbackType('application_expired')).toBe(false)
  })
})

describe('isEmailFallbackType', () => {
  test('covers the poster type, the hunter closure notice and chat messages', () => {
    expect(isEmailFallbackType('message')).toBe(true) // #1192
    expect(isEmailFallbackType('application')).toBe(true)
    expect(isEmailFallbackType('application_pending_reminder')).toBe(false)
    expect(isEmailFallbackType('application_expired')).toBe(true)
    expect(isEmailFallbackType('application_bounty_closed')).toBe(false)
    expect(isEmailFallbackType('bounty_nearby')).toBe(false)
  })

  test('SBA-09: the daily closure digest emails only as a fallback', () => {
    expect(isEmailFallbackType('application_closure_digest')).toBe(true)
    expect(isEmailSuppressedType('application_closure_digest')).toBe(false)
  })
})

describe('isEmailSuppressedType', () => {
  test('pending-application reminders never reach email, by fallback or fan-out', () => {
    expect(isEmailSuppressedType('application_pending_reminder')).toBe(true)
  })

  test('every other type keeps its email path', () => {
    expect(isEmailSuppressedType('application')).toBe(false)
    expect(isEmailSuppressedType('application_expired')).toBe(false)
    expect(isEmailSuppressedType('bounty_nearby')).toBe(false)
    expect(isEmailSuppressedType('payout_paid')).toBe(false)
  })
})

describe('fallbackDedupeKey for the hunter closure', () => {
  test('never collides with the poster email for the same application', () => {
    const poster = fallbackDedupeKey({ request_id: 'r1' }, 'o1', 'application')
    const hunter = fallbackDedupeKey({ requestId: 'r1' }, 'o2', 'application_expired')
    expect(poster).toBe('request:r1')
    expect(hunter).toBe('closed:r1')
  })

  test('accepts the legacy applicationId payload key', () => {
    expect(fallbackDedupeKey({ applicationId: 'r2' }, 'o3', 'application_expired')).toBe('closed:r2')
  })
})

describe('buildHunterClosedEmail', () => {
  test('is worded as a closure, not a poster decision', () => {
    for (const reason of ['no_response', 'poster_absent', null]) {
      const { title, body } = buildHunterClosedEmail({ bountyTitle: 'Walk my dog', reason })
      expect(title).toBe('Your application to "Walk my dog" closed')
      expect(body).toMatch(/wasn't a rejection/)
      expect(body).not.toMatch(/declined|rejected you|chose/i)
    }
    expect(buildHunterClosedEmail({ bountyTitle: 'X', reason: 'poster_absent' }).body).toMatch(/hasn't been active/)
    expect(buildHunterClosedEmail({ bountyTitle: 'X', reason: 'no_response' }).body).toMatch(/didn't make a decision in time/)
  })

  // The sweep leaves funded bounties open (flagged stale), so the copy may only
  // claim the bounty closed when data.bountyClosed says it was archived.
  test('only claims the bounty closed when it actually was', () => {
    const archived = buildHunterClosedEmail({ bountyTitle: 'X', reason: 'poster_absent', bountyClosed: true }).body
    const flagged = buildHunterClosedEmail({ bountyTitle: 'X', reason: 'poster_absent', bountyClosed: false }).body
    const unknown = buildHunterClosedEmail({ bountyTitle: 'X', reason: 'poster_absent' }).body
    expect(archived).toMatch(/closed the bounty/)
    expect(flagged).not.toMatch(/closed the bounty/)
    expect(flagged).toMatch(/closed your application/)
    expect(unknown).not.toMatch(/closed the bounty/)
  })
})

describe('selectFallbackCandidates', () => {
  const outcomes = new Map<string, FallbackPushOutcome>([
    ['pushed', { status: 'sent' }],
    ['failed', { status: 'failed', reason: 'push_send_error' }],
    ['no_token', { status: 'failed', reason: 'no_deliverable_token' }],
  ])

  test('push failures and never-attempted push fall back; delivered and quiet hours do not', () => {
    const got = selectFallbackCandidates(
      ['pushed', 'failed', 'no_token', 'push_off', 'quiet'],
      outcomes,
      new Set(['quiet'])
    )
    expect(got).toEqual(['failed', 'no_token', 'push_off'])
  })

  test('a failure outranks quiet hours (push was attempted and failed)', () => {
    expect(selectFallbackCandidates(['failed'], outcomes, new Set(['failed']))).toEqual(['failed'])
  })
})

describe('isLegacyOptedOut', () => {
  const allOn = { applications_enabled: true, acceptances_enabled: true, reminders_enabled: true }

  test('missing preferences row or NULL columns means allowed', () => {
    expect(isLegacyOptedOut('application_expired', null)).toBe(false)
    expect(isLegacyOptedOut('application', { applications_enabled: null, acceptances_enabled: null, reminders_enabled: null })).toBe(false)
  })

  test('hunters are gated by acceptances_enabled, not the poster toggle', () => {
    expect(isLegacyOptedOut('application_expired', { ...allOn, acceptances_enabled: false })).toBe(true)
    expect(isLegacyOptedOut('application_expired', { ...allOn, applications_enabled: false })).toBe(false)
  })

  test('posters are gated by applications_enabled', () => {
    expect(isLegacyOptedOut('application', { ...allOn, applications_enabled: false })).toBe(true)
    expect(isLegacyOptedOut('application', { ...allOn, acceptances_enabled: false })).toBe(false)
    expect(isLegacyOptedOut('application', { ...allOn, reminders_enabled: false })).toBe(false)
  })

  test('types outside the fallback never opt out through this path', () => {
    expect(isLegacyOptedOut('bounty_nearby', { applications_enabled: false, acceptances_enabled: false, reminders_enabled: false })).toBe(false)
  })
})

describe('buildFallbackEmail', () => {
  test('routes poster types to the applicant email and the hunter type to the closure email', () => {
    expect(buildFallbackEmail('application', { bountyTitle: 'X', applicantCount: 3, data: {} }).title)
      .toBe('3 applicants are waiting on "X"')
    const closed = buildFallbackEmail('application_expired', {
      bountyTitle: 'X',
      applicantCount: 1,
      data: { reason: 'poster_absent', bountyClosed: true },
    })
    expect(closed.title).toBe('Your application to "X" closed')
    expect(closed.body).toMatch(/closed the bounty/)
  })

  test('passes replyHandled through to the poster email', () => {
    const body = buildFallbackEmail('application', { bountyTitle: 'X', applicantCount: 1, data: {}, replyHandled: true }).body
    expect(body).toContain(replyExpectation(true))
  })
})

describe('describeTicketError', () => {
  test('extracts the Expo code and message', () => {
    const ticket = {
      status: 'error',
      message: 'Unable to retrieve the FCM server key for the recipient\'s app.',
      details: { error: 'InvalidCredentials' },
    }
    expect(describeTicketError(ticket)).toEqual({
      code: 'InvalidCredentials',
      message: "Unable to retrieve the FCM server key for the recipient's app.",
    })
  })

  test('falls back to unknown when details are missing', () => {
    expect(describeTicketError({ status: 'error' })).toEqual({ code: 'unknown', message: null })
    expect(describeTicketError(null)).toEqual({ code: 'unknown', message: null })
  })

  test('truncates very long provider messages', () => {
    const long = 'x'.repeat(1000)
    const { message } = describeTicketError({ status: 'error', message: long, details: { error: 'E' } })
    expect(message!.length).toBeLessThanOrEqual(301)
    expect(truncateMessage('')).toBeNull()
  })
})

describe('fallbackDedupeKey', () => {
  test('application trigger payload (snake_case request_id)', () => {
    expect(fallbackDedupeKey({ request_id: 'r1' }, 'o1')).toBe('request:r1')
  })

  test('reminder payload (camelCase requestId) dedupes against the same request', () => {
    expect(fallbackDedupeKey({ requestId: 'r1', request_id: 'r1' }, 'o2')).toBe('request:r1')
  })

  test('no request id falls back to the outbox row', () => {
    expect(fallbackDedupeKey({}, 'o3')).toBe('outbox:o3')
  })
})

describe('buildPosterFallbackEmail', () => {
  test('single applicant', () => {
    const { title, body } = buildPosterFallbackEmail({ bountyTitle: 'Walk my dog', applicantCount: 1 })
    expect(title).toBe('Someone applied to "Walk my dog"')
    expect(body).toContain('A hunter applied')
  })

  test('includes the applicant count when more than one is waiting', () => {
    const { title, body } = buildPosterFallbackEmail({ bountyTitle: 'Walk my dog', applicantCount: 4 })
    expect(title).toBe('4 applicants are waiting on "Walk my dog"')
    expect(body).toContain('4 hunters applied')
  })

  test('tolerates a missing title or count', () => {
    const { title } = buildPosterFallbackEmail({ bountyTitle: null, applicantCount: 0 })
    expect(title).toBe('Someone applied to "your bounty"')
  })

  // Incident 2026-10-06: a web-only poster was told to "Accept or decline in
  // the Bounty app", which she never installed.
  test('never sends a web poster to the app', () => {
    for (const applicantCount of [1, 3]) {
      const { body } = buildPosterFallbackEmail({ bountyTitle: 'Trash removal', applicantCount })
      expect(body).not.toMatch(/Bounty app/i)
      expect(body).toMatch(/web browser/)
      expect(body).toMatch(/don’t need the app/)
    }
  })

  // Incident 2026-10-07: she replied "Accept" and nothing happened.
  test('says plainly what a reply does, with or without reply handling', () => {
    const off = buildPosterFallbackEmail({ bountyTitle: 'X', applicantCount: 1 }).body
    expect(off).toContain(replyExpectation(false))
    expect(off).toMatch(/does not accept or decline anyone/)

    const on = buildPosterFallbackEmail({ bountyTitle: 'X', applicantCount: 1, replyHandled: true }).body
    expect(on).toContain(replyExpectation(true))
    expect(on).toMatch(/never accepts anyone/)
  })
})

describe('SBA-09 closure digest email', () => {
  const items = [
    { requestId: 'r1', bountyTitle: 'Fix fence' },
    { requestId: 'r2', bountyTitle: 'Mow lawn' },
    { requestId: 'r3', bountyTitle: '  ' },
  ]

  test('one email per digest, keyed on the digest id', () => {
    expect(fallbackDedupeKey({ digestId: 'd1', items }, 'o1', 'application_closure_digest')).toBe('digest:d1')
    expect(fallbackDedupeKey({}, 'o2', 'application_closure_digest')).toBe('outbox:o2')
  })

  test('sent without a bounty: a digest may have no live alternative to link to', () => {
    expect(fallbackNeedsBounty('application_closure_digest')).toBe(false)
    expect(fallbackNeedsBounty('application')).toBe(true)
    expect(fallbackNeedsBounty('application_expired')).toBe(true)
  })

  test('hunters opt out of it with acceptances_enabled, like the single closure', () => {
    const prefs = { applications_enabled: true, acceptances_enabled: false, reminders_enabled: true }
    expect(isLegacyOptedOut('application_closure_digest', prefs)).toBe(true)
  })

  test('several closures: count, every title, the not-a-rejection line, alternatives', () => {
    const email = buildHunterDigestEmail({
      closedCount: 3,
      items,
      alternatives: [{ title: 'Paint shed' }, { title: 'Logo design' }],
    })
    expect(email.title).toBe('3 of your applications closed')
    expect(email.body).toBe(
      '3 of your applications closed automatically: "Fix fence", "Mow lawn" and "a bounty". ' +
        "This wasn't a rejection. Still open for you: \"Paint shed\" and \"Logo design\"."
    )
  })

  test('one closure, no alternatives: no alternatives line', () => {
    const email = buildHunterDigestEmail({ closedCount: 1, items: [items[0]], alternatives: [] })
    expect(email.title).toBe('Your application to "Fix fence" closed')
    expect(email.body).toBe(`Your application to "Fix fence" closed automatically. This wasn't a rejection.`)
    expect(email.body).not.toContain('Still open')
  })

  test('more than ten closures are summarised', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ bountyTitle: `B${i + 1}` }))
    const email = buildHunterDigestEmail({ closedCount: 12, items: many, alternatives: [] })
    expect(email.body).toContain('"B10" and 2 more.')
    expect(email.body).not.toContain('"B11"')
  })

  test('buildFallbackEmail routes the digest type to the digest email', () => {
    const email = buildFallbackEmail('application_closure_digest', {
      bountyTitle: null,
      applicantCount: 1,
      data: { closedCount: 2, items: items.slice(0, 2), alternatives: [] },
    })
    expect(email.title).toBe('2 of your applications closed')
  })
})
