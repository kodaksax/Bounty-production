import {
  acceptFailureReason,
  classifyAccept,
  classifyHeldPostConfirm,
  classifyDecline,
  classifyRelease,
  classifyWalletRelease,
  PAID_NOT_SAVED,
  releaseWasSent,
  walletPayment,
  explainBountyStatus,
  explainPayment,
  formatMoney,
  normalizeSupportInput,
  summarizeHeldPost,
  summarizeHunter,
  type DecisionState,
} from '../../supabase/functions/poster-web/logic'

const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'

const state = (reqStatus: string, bountyStatus: string, acceptedRequestId: string | null, reqId = R1): DecisionState => ({
  request: { id: reqId, status: reqStatus, hunter_id: 'h1' },
  bounty: { id: B, status: bountyStatus, accepted_request_id: acceptedRequestId },
})

describe('classifyAccept — atomic, idempotent, race-safe outcomes', () => {
  test('a clean accept', () => {
    const r = classifyAccept(state('accepted', 'in_progress', R1), null)
    expect(r).toMatchObject({ ok: true, outcome: 'accepted', httpStatus: 200 })
  })

  // Double click, or the email link and the web page used at once: the second
  // call's RPC fails (request_not_pending) but its own request is the accepted one.
  test('a duplicate accept is a calm success, not an error', () => {
    const r = classifyAccept(state('accepted', 'in_progress', R1), 'request_not_pending')
    expect(r).toMatchObject({ ok: true, outcome: 'already_accepted', httpStatus: 200 })
  })

  // Only one hunter per bounty.
  test('accepting a second applicant after one is chosen is refused', () => {
    const r = classifyAccept(state('rejected', 'in_progress', R2), 'request_not_pending')
    expect(r).toMatchObject({ ok: false, outcome: 'assigned_to_other', httpStatus: 409 })
  })

  test('cancellation winning the race against acceptance', () => {
    const r = classifyAccept(state('rejected', 'cancelled', null), 'bounty_not_open')
    expect(r).toMatchObject({ ok: false, outcome: 'bounty_closed', httpStatus: 409 })
    expect(r.message).toMatch(/no longer open/)
  })

  test('accepting on a completed or archived bounty', () => {
    expect(classifyAccept(state('pending', 'completed', null), 'bounty_not_open').outcome).toBe('bounty_closed')
    expect(classifyAccept(state('pending', 'archived', null), 'bounty_not_open').outcome).toBe('bounty_closed')
  })

  test('the hunter withdrew or the request expired', () => {
    expect(classifyAccept(state('rejected', 'open', null), 'request_not_pending').outcome).toBe('request_closed')
  })

  // A deadlock (40P01) between accept and a concurrent close rolls back
  // everything; state is unchanged, so the honest answer is "try again".
  test('a rolled-back transaction leaves state unchanged and asks for a retry', () => {
    const r = classifyAccept(state('pending', 'open', null), 'deadlock detected')
    expect(r).toMatchObject({ ok: false, outcome: 'retry', httpStatus: 503 })
    expect(r.message).toMatch(/Nothing changed/)
  })

  test('pay-at-accept funding failures say nothing was charged', () => {
    const r = classifyAccept(state('pending', 'open', null), 'insufficient_funds_for_escrow')
    expect(r).toMatchObject({ ok: false, outcome: 'not_funded', httpStatus: 402 })
    expect(r.message).toMatch(/Nothing was charged/)
  })

  test('never claims success the database does not show', () => {
    expect(classifyAccept(state('pending', 'open', null), null).outcome).toBe('retry')
  })

  test('unknown request or bounty', () => {
    expect(classifyAccept({ request: null, bounty: null }, 'request_not_found').httpStatus).toBe(404)
  })
})

describe('posts held for sign-in', () => {
  const row = {
    id: 'p1', title: 'Walk my cat', description: 'Long enough', amount: '25.00', work_type: 'online',
    location: null, deadline: null, created_at: '2026-11-05T00:00:00Z',
    claim_card: { payment_method_id: 'pm_secret', customer_id: 'cus_secret', brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2030 },
  }

  test('shows the owner enough to recognize it, and no Stripe ids', () => {
    const summary = summarizeHeldPost(row)
    expect(summary).toMatchObject({ title: 'Walk my cat', amount: 25, card: { brand: 'visa', last4: '4242' } })
    expect(JSON.stringify(summary)).not.toMatch(/pm_secret|cus_secret/)
  })

  test('confirming publishes', () => {
    expect(classifyHeldPostConfirm([{ pending_id: 'p1', bounty_id: 'b1', outcome: 'created' }])).toMatchObject({
      ok: true, outcome: 'posted', httpStatus: 200, bounty_id: 'b1',
    })
  })

  test('a refused post says so, and that nothing was charged', () => {
    const r = classifyHeldPostConfirm([{ pending_id: 'p1', bounty_id: null, outcome: 'failed' }])
    expect(r).toMatchObject({ ok: false, outcome: 'refused', httpStatus: 409 })
    expect(r.message).toMatch(/wasn’t charged/)
  })

  test('another account, an expired hold or a repeat finds nothing', () => {
    expect(classifyHeldPostConfirm([])).toMatchObject({ ok: false, outcome: 'not_found', httpStatus: 404 })
    expect(classifyHeldPostConfirm(null)).toMatchObject({ outcome: 'not_found' })
  })
})

describe('accepting through accept-bounty-request', () => {
  const postgrest = (message: string) =>
    JSON.stringify({ error: 'x', details: JSON.stringify({ code: 'P0001', message }) })

  test('a card that could not pay has its own outcome, so the page can offer Checkout', () => {
    const reason = acceptFailureReason(402, JSON.stringify({ code: 'card_charge_failed', fallback: 'top_up' }))
    const r = classifyAccept(state('pending', 'open', null), reason)
    expect(r).toMatchObject({ ok: false, outcome: 'card_failed', httpStatus: 402 })
    expect(r.message).toMatch(/another card/)
  })

  test('the database reason still classifies', () => {
    const reason = acceptFailureReason(402, postgrest('insufficient_funds_for_escrow'))
    expect(classifyAccept(state('pending', 'open', null), reason).outcome).toBe('not_funded')
  })

  test('a duplicate stays a calm success', () => {
    const reason = acceptFailureReason(409, postgrest('request_not_pending'))
    expect(classifyAccept(state('accepted', 'in_progress', R1), reason).outcome).toBe('already_accepted')
  })

  test('a gateway error with nothing changed is a retry', () => {
    const reason = acceptFailureReason(502, '<html>')
    expect(reason).toBe('http_502')
    expect(classifyAccept(state('pending', 'open', null), reason).outcome).toBe('retry')
  })

  test('a timeout after the hire went through is reported as a hire, because state decides', () => {
    expect(classifyAccept(state('accepted', 'in_progress', R1), 'network: timed out').outcome).toBe('already_accepted')
  })
})

describe('classifyDecline', () => {
  test('declined', () => {
    expect(classifyDecline(state('rejected', 'open', null), 1)).toMatchObject({ ok: true, outcome: 'declined' })
  })
  test('a repeat decline is a no-op success', () => {
    expect(classifyDecline(state('rejected', 'open', null), 0)).toMatchObject({ ok: true, outcome: 'already_declined' })
  })
  test('cannot decline someone already accepted', () => {
    const r = classifyDecline(state('accepted', 'in_progress', R1), 0)
    expect(r).toMatchObject({ ok: false, httpStatus: 409 })
    expect(r.message).toMatch(/already accepted/)
  })
})

describe('classifyRelease — what the poster is told after confirming', () => {
  test('paid', () => {
    expect(classifyRelease(200, { released: true, status: 'released' })).toMatchObject({ outcome: 'paid', needsSupport: false })
  })
  test('transfer requested, awaiting Stripe (the 409 reuse response too)', () => {
    expect(classifyRelease(200, { released: false, status: 'release_pending' }).outcome).toBe('payment_on_its_way')
    expect(classifyRelease(409, { status: 'release_pending', reused: true }).outcome).toBe('payment_on_its_way')
  })
  // Most hunters have not finished Connect onboarding (2026-10-08).
  test('hunter not payout-ready: confirmation stands, money held, a person follows up', () => {
    for (const code of ['hunter_not_onboarded', 'hunter_payouts_disabled']) {
      const r = classifyRelease(400, { code })
      expect(r).toMatchObject({ ok: true, outcome: 'needs_hunter_payout_setup', needsSupport: true })
      expect(r.message).toMatch(/money stays held/)
    }
  })
  test('server or network trouble asks for a retry and says money is held', () => {
    for (const status of [0, 500, 503]) {
      const r = classifyRelease(status, null)
      expect(r).toMatchObject({ ok: false, outcome: 'retry' })
      expect(r.message).toMatch(/still held/)
    }
  })
  test('any other refusal is handed to a person, never shown as paid', () => {
    const r = classifyRelease(409, { code: 'invalid_status', status: 'refunded' })
    expect(r).toMatchObject({ outcome: 'support_will_finish', needsSupport: true })
  })
})

describe('a wallet-funded bounty (#1182)', () => {
  // Every job paid for when the poster hires is held in the wallet ledger. The
  // page asked the card endpoint to pay it, got "no payment record", and told
  // the poster a person would finish it. Nobody was paid.
  test('reads the wallet endpoint’s answers', () => {
    expect(classifyWalletRelease(200, { success: true, transactionId: 'tx' })).toMatchObject({ ok: true, outcome: 'paid', needsSupport: false })
    expect(
      classifyWalletRelease(409, { code: 'duplicate_transaction', settlementType: 'release', settlementStatus: 'completed' }).outcome
    ).toBe('paid')
    expect(
      classifyWalletRelease(409, { code: 'duplicate_transaction', settlementType: 'refund', settlementStatus: 'completed' })
    ).toMatchObject({ outcome: 'support_will_finish', needsSupport: true })
    expect(classifyWalletRelease(409, { code: 'release_under_review', status: 'release_pending' })).toMatchObject({
      outcome: 'support_will_finish',
      needsSupport: false,
    })
    expect(classifyWalletRelease(503, null).outcome).toBe('retry')
  })

  test('the work may be marked approved for the two "sent" answers only', () => {
    const answers = {
      paid: classifyRelease(200, { released: true, status: 'released' }),
      onItsWay: classifyRelease(200, { status: 'release_pending', transferId: 'tr_1' }),
      setup: classifyRelease(400, { code: 'hunter_not_onboarded' }),
      held: classifyRelease(409, { code: 'release_under_review', status: 'release_pending' }),
      refused: classifyRelease(409, { code: 'invalid_status' }),
      trouble: classifyRelease(0, null),
    }
    expect(Object.entries(answers).filter(([, r]) => releaseWasSent(r)).map(([name]) => name)).toEqual(['paid', 'onItsWay'])
  })

  test('paid but not saved says both, and never reads as "not paid"', () => {
    expect(PAID_NOT_SAVED).toMatchObject({ ok: false, outcome: 'retry', httpStatus: 503 })
    expect(PAID_NOT_SAVED.message).toMatch(/has been paid/)
    expect(PAID_NOT_SAVED.message).toMatch(/Nothing will be paid twice/)
    // The plain retry no longer claims the confirmation was recorded: it isn't.
    expect(classifyRelease(0, null).message).not.toMatch(/you confirmed/i)
  })

  test('the ledger says where the money is', () => {
    const escrow = { type: 'escrow', amount: '-25.00' }
    expect(walletPayment([])).toBeNull()
    expect(walletPayment([escrow])).toEqual({ status: 'captured', amount: 25, wallet: true })
    // The release row is what the hunter received; the poster paid the escrow.
    expect(walletPayment([escrow, { type: 'release', amount: '23.00' }])).toEqual({ status: 'released', amount: 25, wallet: true })
    expect(walletPayment([escrow, { type: 'refund', amount: '25.00' }])).toEqual({ status: 'refunded', amount: 25, wallet: true })
  })

  test('REGRESSION: once paid, the page says so instead of "we can’t show the payment"', () => {
    const done = { amount: 25, funding_mode: 'at_accept', status: 'completed' }
    const paid = explainPayment(walletPayment([{ type: 'escrow', amount: -25 }, { type: 'release', amount: 23 }]), done)
    expect(paid).toMatchObject({ state: 'paid_out', label: 'Paid to your hunter' })
    expect(paid.explanation).toBe('You paid $25, and your hunter has been paid.')
    const back = explainPayment(walletPayment([{ type: 'escrow', amount: -25 }, { type: 'refund', amount: 25 }]), { ...done, status: 'cancelled' })
    expect(back.explanation).toBe('$25 went back to your Bounty balance.')
    expect(back.explanation).not.toMatch(/card/)
    // Held at post from the balance: also used to fall through to "unknown".
    const atPost = { amount: 25, funding_mode: 'at_post', status: 'in_progress' }
    expect(explainPayment(walletPayment([{ type: 'escrow', amount: -25 }]), atPost).state).toBe('held')
  })
})

describe('explainPayment — accurate, plain English', () => {
  it('a saved-card bounty before hire says the card is saved and nothing was charged', () => {
    const b = { amount: 40, funding_mode: 'at_accept', status: 'open' }
    const p = explainPayment(null, b, { hasSavedCard: true })
    expect(p).toMatchObject({ state: 'card_saved', label: 'Card saved' })
    expect(p.explanation).toMatch(/^Card saved, you’ll be charged when you hire someone\./)
    expect(p.explanation).not.toMatch(/\bpaid\b/)
    expect(explainPayment(null, b).state).toBe('pay_at_hire')
    expect(explainPayment({ status: 'captured', amount: 40 }, b, { hasSavedCard: true }).state).toBe('held')
    expect(explainPayment(null, { ...b, is_for_honor: true }, { hasSavedCard: true }).state).toBe('not_paid')
  })

  it('REGRESSION: a wallet-funded hire says the money is held, not "we can’t show the payment"', () => {
    // Staging, 2026-11-10: hired through the balance, there's no bounty_payments
    // row, and the in-progress bounty read "Payment details … Contact us".
    const hired = { amount: 25, funding_mode: 'at_accept', status: 'in_progress' }
    const p = explainPayment(null, hired, { hasSavedCard: true })
    expect(p).toMatchObject({ state: 'held', label: '$25 held safely' })
    expect(p.explanation).toMatch(/paid only after you confirm/)
    expect(explainPayment(null, { ...hired, status: 'completed' }).state).toBe('unknown')
  })

  test('a web-posted bounty: paid up front and held until the poster confirms', () => {
    const p = explainPayment({ status: 'captured', amount: '35.00' }, { amount: 35, funding_mode: 'at_post' })
    expect(p.state).toBe('held')
    expect(p.label).toBe('$35 held safely')
    expect(p.explanation).toMatch(/paid only after you confirm/)
  })
  test('refunds, releases and unknowns', () => {
    expect(explainPayment({ status: 'refunded', amount: 35 }, {}).state).toBe('refunded')
    expect(explainPayment({ status: 'release_pending', amount: 35 }, {}).state).toBe('releasing')
    expect(explainPayment({ status: 'released', amount: 35 }, {}).state).toBe('paid_out')
    // App-wallet bounties have no bounty_payments row: never invent a story.
    const unknown = explainPayment(null, { amount: 20, funding_mode: 'at_accept' })
    expect(unknown.state).toBe('unknown')
    expect(unknown.explanation).toMatch(/Contact us/)
  })
  test('never tells a web customer to open the app', () => {
    for (const status of ['captured', 'release_pending', 'released', 'failed', 'refund_pending', 'refunded', null]) {
      expect(explainPayment({ status, amount: 35 }, {}).explanation).not.toMatch(/\bapp\b/i)
    }
  })
  test('formatMoney', () => {
    expect(formatMoney('35.00')).toBe('$35')
    expect(formatMoney(12.5)).toBe('$12.50')
    expect(formatMoney('x')).toBe('Your payment')
  })
})

describe('explainBountyStatus', () => {
  test('open with and without applicants', () => {
    expect(explainBountyStatus('open', { pendingApplicants: 0, hasSubmission: false }).label).toMatch(/Waiting/)
    expect(explainBountyStatus('open', { pendingApplicants: 1, hasSubmission: false }).label).toBe('1 person wants this job')
    expect(explainBountyStatus('open', { pendingApplicants: 4, hasSubmission: false }).label).toBe('4 people want this job')
  })
  test('in progress, before and after the hunter marks it done', () => {
    expect(explainBountyStatus('in_progress', { pendingApplicants: 0, hasSubmission: false }).label).toMatch(/on the job/)
    expect(explainBountyStatus('in_progress', { pendingApplicants: 0, hasSubmission: true }).label).toMatch(/marked done/)
  })
  test('every status has words, and none sends people to the app', () => {
    for (const s of ['open', 'in_progress', 'completed', 'cancelled', 'cancellation_requested', 'archived', 'weird', null]) {
      const e = explainBountyStatus(s, { pendingApplicants: 0, hasSubmission: false })
      expect(e.label.length).toBeGreaterThan(0)
      expect(e.explanation).not.toMatch(/\bapp\b/i)
    }
  })
})

describe('summarizeHunter — only what a poster should see', () => {
  const profile = {
    id: 'h1',
    full_name: 'Jordan Maglalang',
    username: 'jm',
    email: 'jordan@example.com',
    phone: '555-0100',
    latitude: 38.8,
    longitude: -77.1,
    stripe_connect_account_id: 'acct_123',
    risk_score: 80,
    avatar: 'https://cdn.example/a.png',
    created_at: '2026-01-01T00:00:00Z',
    id_verification_status: 'verified',
    phone_verified: true,
  }
  const ratings = [
    { rating: 5, comment: 'Great', created_at: '2026-09-01T00:00:00Z' },
    { rating: 4, comment: null, created_at: '2026-09-10T00:00:00Z' },
  ]

  test('allowlisted fields, with verification and reviews', () => {
    const h = summarizeHunter(profile, { rating_avg: 4.5, rating_count: 2, hunter_completed: 7 }, ratings)!
    expect(h.name).toBe('Jordan M.')
    expect(h.id_verified).toBe(true)
    expect(h.phone_verified).toBe(true)
    expect(h.rating_average).toBe(4.5)
    expect(h.rating_count).toBe(2)
    expect(h.completed_jobs).toBe(7)
    expect(h.recent_reviews[0].created_at).toBe('2026-09-10T00:00:00Z')
  })

  test('no contact, location, payment or risk data ever leaves', () => {
    const json = JSON.stringify(summarizeHunter(profile, { rating_avg: 4.5, rating_count: 2, hunter_completed: 7 }, ratings))
    for (const leaked of ['jordan@example.com', '555-0100', '38.8', '-77.1', 'acct_123', 'risk', 'Maglalang']) {
      expect(json).not.toContain(leaked)
    }
  })

  test('a non-https avatar is dropped; a missing profile is null', () => {
    expect(summarizeHunter({ ...profile, avatar: 'javascript:alert(1)' }, null, [])!.avatar_url).toBeNull()
    expect(summarizeHunter(null, null, [])).toBeNull()
  })
})

describe('normalizeSupportInput', () => {
  test('a message, or just a call-back number, is enough', () => {
    expect(normalizeSupportInput({ reason: 'not_done', message: 'They never came' }).error).toBeUndefined()
    expect(normalizeSupportInput({ phone: '(703) 555-0100' })).toMatchObject({ phone: '(703) 555-0100' })
  })
  test('empty input asks for something, unknown reasons become other', () => {
    expect(normalizeSupportInput({ message: '' }).error).toBeTruthy()
    expect(normalizeSupportInput({ reason: 'drop table', message: 'hello' }).reason).toBe('other')
  })
  test('markup is stripped and length capped', () => {
    const r = normalizeSupportInput({ message: '<script>x</script>' + 'a'.repeat(5000) })
    expect(r.message).not.toMatch(/[<>]/)
    expect(r.message.length).toBeLessThanOrEqual(2000)
  })
})

describe('normalizeProofConsentInput — the "Share your result" form', () => {
  const { normalizeProofConsentInput } = require('../../supabase/functions/poster-web/logic')

  test('an answer is required', () => {
    expect(normalizeProofConsentInput({}).error).toBe('Choose whether we can share this job.')
    expect(normalizeProofConsentInput(null).error).toBeDefined()
  })

  test('no to the page is no to everything on it', () => {
    const r = normalizeProofConsentInput({
      share_task: false, share_photos: true, share_testimonial: true, testimonial: 'Great', attribution: 'first_name', first_name: 'Dana',
    })
    expect(r).toMatchObject({ shareTask: false, sharePhotos: false, shareTestimonial: false, testimonial: null, attribution: 'anonymous', firstName: null })
    expect(r.error).toBeUndefined()
  })

  test('a quote permission needs a quote; markup and runs of space are dropped', () => {
    expect(normalizeProofConsentInput({ share_task: true, share_testimonial: true, testimonial: '   ' }).shareTestimonial).toBe(false)
    const r = normalizeProofConsentInput({ share_task: true, share_testimonial: true, testimonial: ' Fast <b>and</b>\n\n tidy ' })
    expect(r).toMatchObject({ shareTestimonial: true, testimonial: 'Fast and tidy' })
    // A quote that is only markup is no quote.
    expect(normalizeProofConsentInput({ share_task: true, share_testimonial: true, testimonial: '<br/><img src=x onerror=alert(1)>' }))
      .toMatchObject({ shareTestimonial: false, testimonial: null })
  })

  test('stripMarkup removes whole tags and leaves no bracket behind', () => {
    const { stripMarkup } = require('../../supabase/functions/poster-web/logic')
    expect(stripMarkup('<p>Great</p><p>job</p>')).toBe('Great job')
    expect(stripMarkup('<script>alert(1)</script>Nice')).toBe('alert(1) Nice')
    expect(stripMarkup('Under <$50, done in 2 hrs >:)')).toBe('Under $50, done in 2 hrs :)')
    expect(stripMarkup('<<b>>bold<</b>>')).toBe('bold')
    expect(stripMarkup('5 < 10 and 10 > 5')).toBe('5 10 and 10 5')
    expect(stripMarkup('<!-- hidden -->Hi')).toBe('Hi')
    for (const s of ['<a href="x">hi</a>', '< b >x', 'a<b', '<<<>>>', '<<script>script>']) expect(stripMarkup(s)).not.toMatch(/[<>]/)
  })

  test('first names: letters only, otherwise asks again', () => {
    expect(normalizeProofConsentInput({ share_task: true, attribution: 'first_name', first_name: 'Dana' })).toMatchObject({ attribution: 'first_name', firstName: 'Dana' })
    expect(normalizeProofConsentInput({ share_task: true, attribution: 'first_name', first_name: 'José' }).error).toBeUndefined()
    expect(normalizeProofConsentInput({ share_task: true, attribution: 'first_name', first_name: 'dana@example.com' }).error).toMatch(/first name/)
    expect(normalizeProofConsentInput({ share_task: true, attribution: 'first_name', first_name: '' }).error).toMatch(/first name/)
  })

  test('long quotes are refused, not truncated', () => {
    expect(normalizeProofConsentInput({ share_task: true, testimonial: 'a'.repeat(601) }).error).toMatch(/600/)
  })
})
