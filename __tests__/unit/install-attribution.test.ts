import * as fs from 'fs'
import * as path from 'path'
import {
  attributionPersonProperties,
  cleanDistinctId,
  fingerprintConfidence,
  fingerprintDays,
  installReferrerState,
  isIgnoredReferrerHost,
  isReportable,
  type MatchInput,
  parseFirstTouch,
  parseHandoffText,
  parseInstallReferrer,
  REPORTABLE_CONFIDENCE,
  resolveInstallMatch,
} from '../../supabase/functions/_shared/install-attribution'

const CLICK = '5f2b8a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const NOW = new Date('2026-10-21T12:00:00Z')

function input(overrides: Partial<MatchInput> = {}): MatchInput {
  return {
    os: 'ios',
    referrer: null,
    handoffClickId: null,
    handoffClickExists: false,
    referrerClickExists: false,
    webUtm: null,
    branch: null,
    fingerprintCandidates: [],
    now: NOW,
    ...overrides,
  }
}

const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()

describe('parseInstallReferrer', () => {
  test('reads the UTMs and click id app-link puts in the Play referrer', () => {
    const parsed = parseInstallReferrer(
      `utm_source=heycatch&utm_medium=web&utm_campaign=a&utm_content=hero-get-app&click_id=${CLICK.toUpperCase()}`
    )
    expect(parsed).toEqual({
      utm: { source: 'heycatch', medium: 'web', campaign: 'a', content: 'hero-get-app', term: undefined },
      clickId: CLICK,
    })
  })

  test('an organic Play Store install is a real, known source', () => {
    expect(parseInstallReferrer('utm_source=google-play&utm_medium=organic')?.utm.source).toBe(
      'google-play'
    )
  })

  test('nothing usable resolves to null, including Play\'s "(not set)"', () => {
    expect(parseInstallReferrer('')).toBeNull()
    expect(parseInstallReferrer(undefined)).toBeNull()
    expect(parseInstallReferrer('utm_source=(not%20set)&utm_medium=(not%20set)')).toBeNull()
    expect(parseInstallReferrer('click_id=not-a-uuid')).toBeNull()
  })
})

describe('resolveInstallMatch', () => {
  test('Android with a referrer is deterministic, and keeps the click only if it exists', () => {
    const referrer = parseInstallReferrer(`utm_source=website&click_id=${CLICK}`)
    expect(resolveInstallMatch(input({ os: 'android', referrer, referrerClickExists: true }))).toMatchObject({
      method: 'play_referrer',
      confidence: 1,
      clickId: CLICK,
    })
    expect(resolveInstallMatch(input({ os: 'android', referrer })).clickId).toBeNull()
  })

  test('the referrer beats an inference even when a fingerprint candidate exists', () => {
    const match = resolveInstallMatch(
      input({
        os: 'android',
        referrer: parseInstallReferrer('utm_source=google-play&utm_medium=organic'),
        fingerprintCandidates: [{ click_id: CLICK, clicked_at: minutesAgo(5) }],
      })
    )
    expect(match.method).toBe('play_referrer')
    expect(match.utm.source).toBe('google-play')
  })

  test('iOS clipboard handoff counts only for a click that exists', () => {
    expect(
      resolveInstallMatch(input({ handoffClickId: CLICK, handoffClickExists: true }))
    ).toMatchObject({ method: 'clipboard_handoff', confidence: 1, clickId: CLICK })
    expect(resolveInstallMatch(input({ handoffClickId: CLICK })).method).toBe('unattributed')
  })

  test('a web signup in the browser that clicked is deterministic', () => {
    expect(
      resolveInstallMatch(input({ os: 'web', webUtm: { source: 'google' } }))
    ).toMatchObject({ method: 'web_session', confidence: 1 })
  })

  test('IP + OS + time never reaches the reportable bar', () => {
    for (const candidates of [
      [{ click_id: CLICK, clicked_at: minutesAgo(2) }],
      [{ click_id: CLICK, clicked_at: minutesAgo(600) }],
      [
        { click_id: CLICK, clicked_at: minutesAgo(2) },
        { click_id: 'b'.repeat(8) + CLICK.slice(8), clicked_at: minutesAgo(3) },
      ],
    ]) {
      const match = resolveInstallMatch(input({ fingerprintCandidates: candidates }))
      expect(match.method).toBe('fingerprint')
      expect(match.confidence).toBeLessThan(REPORTABLE_CONFIDENCE)
      expect(isReportable(match)).toBe(false)
    }
  })

  test('no evidence is unattributed, and unattributed rows stay reportable as such', () => {
    const match = resolveInstallMatch(input())
    expect(match).toMatchObject({ method: 'unattributed', confidence: 0, clickId: null })
    expect(isReportable(match)).toBe(true)
  })

  test('Branch is deterministic only when Branch says the match is guaranteed', () => {
    const branch = { utm: { source: 'reddit' }, guaranteed: false }
    expect(resolveInstallMatch(input({ branch })).confidence).toBeLessThan(REPORTABLE_CONFIDENCE)
    expect(resolveInstallMatch(input({ branch: { ...branch, guaranteed: true } })).confidence).toBe(1)
  })

  test('a validated Branch click id is returned for the attribution claim', () => {
    expect(
      resolveInstallMatch(
        input({ branch: { utm: { source: 'reddit' }, guaranteed: true, clickId: CLICK } })
      )
    ).toMatchObject({ method: 'branch_deferred_link', confidence: 1, clickId: CLICK })
  })
})

describe('fingerprintConfidence', () => {
  test('ignores clicks outside the window or in the future', () => {
    expect(fingerprintConfidence([{ click_id: CLICK, clicked_at: minutesAgo(25 * 60) }], NOW)).toBeNull()
    expect(fingerprintConfidence([{ click_id: CLICK, clicked_at: minutesAgo(-5) }], NOW)).toBeNull()
  })

  test('hashes cover today and yesterday so a click just before midnight still matches', () => {
    expect(fingerprintDays(new Date('2026-10-21T00:10:00Z'))).toEqual(['2026-10-21', '2026-10-20'])
  })
})

describe('handoff and distinct ids', () => {
  test('parses only the website\'s own handoff URL', () => {
    expect(parseHandoffText(`https://www.bountyfinder.net/?install=${CLICK}`)).toBe(CLICK)
    expect(parseHandoffText(`https://bountyfinder.net.evil.example/?install=${CLICK}`)).toBeNull()
    expect(parseHandoffText('some copied text')).toBeNull()
  })

  test('distinct ids are limited to a safe character set', () => {
    expect(cleanDistinctId('0192f3a4-5b6c-7d8e-9f01-23456789abcd')).toBe(
      '0192f3a4-5b6c-7d8e-9f01-23456789abcd'
    )
    expect(cleanDistinctId('"},{"event":"x')).toBeUndefined()
  })
})

// The website writes an untagged visit's referrer hostname into utm_source
// (Bounty-landing-page assets/analytics.js), so this is the shape it sends.
const referredBy = (host: string) => ({
  utm_source: host,
  utm_medium: 'referral',
  referrer: `https://${host}/some/path`,
  landing: '/post-success',
})
const DIRECT = {
  source: undefined,
  medium: undefined,
  campaign: undefined,
  content: undefined,
  term: undefined,
}

describe('false referrers', () => {
  test.each([
    ['a Stripe Checkout return', 'checkout.stripe.com'],
    ['another Stripe subdomain', 'billing.stripe.com'],
    ['stripe.com itself', 'stripe.com'],
    ['any case or trailing dot', 'Checkout.Stripe.com.'],
    ['Google sign-in', 'accounts.google.com'],
    ['Apple sign-in', 'appleid.apple.com'],
    ['our website', 'bountyfinder.net'],
    ['our website subdomain', 'preview.bountyfinder.net'],
    ['our app link domain', 'bountyfinder.app'],
    ['the host app-link runs on', 'xwlwqzzphmmhghiqvkeu.supabase.co'],
  ])('%s counts as a direct visit', (_name, host) => {
    expect(isIgnoredReferrerHost(host)).toBe(true)
    expect(parseFirstTouch(referredBy(host))).toEqual(DIRECT)
  })

  test.each([
    'notstripe.com',
    'stripe.com.evil.com',
    'stripe.community',
    'notbountyfinder.net',
    'bountyfinder.net.evil.com',
    'google.com',
    'apple.com',
    'other-project.supabase.co',
    'stripe',
  ])('%s is kept', host => {
    expect(isIgnoredReferrerHost(host)).toBe(false)
    expect(parseFirstTouch(referredBy(host))).toMatchObject({ source: host, medium: 'referral' })
  })

  test('a campaign source wins over an ignored referrer', () => {
    expect(
      parseFirstTouch({
        utm_source: 'reddit',
        utm_medium: 'social',
        utm_campaign: 'spring',
        referrer: 'https://checkout.stripe.com/c/pay/cs_live_x',
      })
    ).toMatchObject({ source: 'reddit', medium: 'social', campaign: 'spring' })
  })

  test('dropping the referrer keeps the tags the visit really carried', () => {
    expect(
      parseFirstTouch({ ...referredBy('checkout.stripe.com'), utm_medium: 'email', utm_campaign: 'spring' })
    ).toMatchObject({ source: undefined, medium: 'email', campaign: 'spring' })
  })

  test('a Stripe return resolves to exactly what a plain direct visit does', () => {
    const resolve = (touch: unknown) =>
      resolveInstallMatch(input({ os: 'web', webUtm: parseFirstTouch(touch) }))
    const direct = resolve({ landing: '/', at: '2026-12-15T00:00:00Z' })
    expect(direct).toEqual({ method: 'web_session', confidence: 1, clickId: null, utm: DIRECT })
    expect(resolve(referredBy('checkout.stripe.com'))).toEqual(direct)
  })

  test('no first touch at all is still null', () => {
    expect(parseFirstTouch(undefined)).toBeNull()
    expect(parseFirstTouch('checkout.stripe.com')).toBeNull()
    expect(parseFirstTouch([])).toBeNull()
  })
})

describe('attributionPersonProperties', () => {
  const row = (overrides: Record<string, unknown>) => ({
    match_method: 'web_session',
    match_confidence: 1,
    first_click_id: null,
    first_utm_source: null,
    first_utm_campaign: null,
    ...overrides,
  })
  const known = (method: string, source?: string) => ({
    $set: { attribution_status: 'known', attribution_method: method },
    ...(source ? { $set_once: { install_source: source } } : {}),
  })

  test('a campaign, a click and the Play Store are known', () => {
    expect(attributionPersonProperties(row({ first_utm_source: 'google.com' }))).toEqual(
      known('web_session', 'google.com')
    )
    expect(attributionPersonProperties(row({ first_utm_campaign: 'spring' }))).toEqual(
      known('web_session')
    )
    expect(
      attributionPersonProperties(
        row({ match_method: 'clipboard_handoff', first_click_id: CLICK, first_utm_source: 'website' })
      )
    ).toEqual(known('clipboard_handoff', 'website'))
    expect(
      attributionPersonProperties(
        row({ match_method: 'play_referrer', first_utm_source: 'google-play' })
      )
    ).toEqual(known('play_referrer', 'google-play'))
  })

  test('confidence at the bar is known; below it is inferred and never sets install_source', () => {
    const at = (match_confidence: number | string) =>
      attributionPersonProperties(
        row({ match_method: 'fingerprint', match_confidence, first_utm_source: 'reddit' })
      )
    expect(at(REPORTABLE_CONFIDENCE)).toEqual(known('fingerprint', 'reddit'))
    expect(at('0.7')).toEqual({
      $set: { attribution_status: 'inferred', attribution_method: 'fingerprint' },
    })
  })

  test('nothing found, a direct web visit included, is unknown', () => {
    expect(attributionPersonProperties(row({}))).toEqual({
      $set: { attribution_status: 'unknown', attribution_method: 'web_session' },
    })
    expect(
      attributionPersonProperties(row({ match_method: 'unattributed', match_confidence: 0 }))
    ).toEqual({ $set: { attribution_status: 'unknown', attribution_method: 'unattributed' } })
  })

  test('a row already credited to Stripe is read as it stands, never changed, never reported', () => {
    const stored = Object.freeze(
      row({ first_utm_source: 'checkout.stripe.com', already_attributed: true })
    )
    expect(attributionPersonProperties(stored)).toEqual({
      $set: { attribution_status: 'unknown', attribution_method: 'web_session' },
    })
    expect(stored.first_utm_source).toBe('checkout.stripe.com')
  })
})

describe('installReferrerState', () => {
  test.each([
    [undefined, 'missing'],
    ['', 'missing'],
    ['(not set)', 'not_set'],
    ['utm_source=(not%20set)&utm_medium=(not%20set)', 'not_set'],
    ['utm_source=(not+set)&utm_medium=(not+set)', 'not_set'],
    ['utm_source=google-play&utm_medium=organic', 'organic'],
    [`utm_source=website&click_id=${CLICK}`, 'click'],
    ['utm_source=reddit&utm_medium=social', 'campaign'],
    ['gclid=abc123', 'unrecognized'],
  ])('%s -> %s', (raw, state) => {
    expect(installReferrerState(raw)).toBe(state)
  })
})

describe('marketing-attribute (source contract)', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../', p), 'utf8')
  const fn = read('supabase/functions/marketing-attribute/index.ts')
  const writer = read('supabase/migrations/20261021180000_install_attribution_writer.sql')

  test('an existing first-touch row is returned before anything is written', () => {
    const body = writer.slice(
      writer.indexOf('create or replace function public.fn_claim_install_attribution')
    )
    const earlyReturn = body.indexOf("jsonb_build_object('already_attributed', true)")
    expect(earlyReturn).toBeGreaterThan(-1)
    expect(earlyReturn).toBeLessThan(body.indexOf('insert into public.marketing_attribution'))
    expect(body).not.toMatch(/(update|delete from) public\.marketing_attribution/i)
    // The function's only way to write is that claim.
    expect(fn).not.toMatch(/\.(insert|update|upsert|delete)\(/)
    expect(fn).not.toContain("from('marketing_attribution')")
  })

  test('PostHog is told in the background, after the claim and before the merge can return', () => {
    const send = fn.indexOf("capture(user.id, '$set'")
    expect(send).toBeGreaterThan(fn.indexOf("admin.rpc('fn_claim_install_attribution'"))
    expect(send).toBeLessThan(fn.indexOf('Web identity merge is pending'))
    expect(fn).not.toContain('await capture(')
  })
})
