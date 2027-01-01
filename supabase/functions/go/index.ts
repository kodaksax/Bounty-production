// Bounty · Marketing click redirector
// Public endpoint. Every social post links here. Logs the click with full campaign
// context, then redirects to the right store with an attribution payload attached.
//
//   GET /go?c=<creative_id>                     primary form published in posts
//   GET /go?c=<creative_id>&k=<campaign_id>&p=<platform>&a=<audience>&s=<style>
//                                               self-registering form (n8n emits this)
//   GET /go?...&to=web                          force the landing page instead of a store
//
// SELF-REGISTRATION: if the creative is not yet in marketing_creatives, the campaign
// context in the URL is used to create it on the fly. This means a click is never lost
// because a metadata sync had not run yet - publishing and analytics stay decoupled.
//
// Raw IP is never stored. Only sha256(ip + salt + yyyy-mm-dd), which rotates daily and
// cannot be used to follow a person across days.

import { createClient } from 'jsr:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const IP_SALT      = Deno.env.get('ATTRIBUTION_IP_SALT') ?? 'bounty-default-salt-change-me'

const APP_STORE    = 'https://apps.apple.com/us/app/bountyfinder/id6756679797'
const PLAY_STORE   = 'https://play.google.com/store/apps/details?id=app.bountyfinder.BOUNTYExpo'
// NOTE (2026-08-15): the naked apex domain does not reliably serve the app (confirmed
// 404 on a live click) - all real, working traffic in analytics lands on the www host.
// Point the fallback there directly instead of depending on an apex->www redirect.
const WEB_FALLBACK = 'https://www.bountyfinder.net/'

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

function deviceFromUA(ua: string): { device: string; os: string } {
  const u = (ua || '').toLowerCase()
  if (/iphone|ipad|ipod/.test(u)) return { device: 'ios', os: 'iOS' }
  if (/android/.test(u))          return { device: 'android', os: 'Android' }
  if (/windows|macintosh|linux|cros/.test(u)) return { device: 'desktop', os: 'Desktop' }
  return { device: 'other', os: 'unknown' }
}

function appendParams(url: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(url)
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v)
  return u.toString()
}

function buildDestination(campaignId: string, creativeId: string, platform: string, term?: string) {
  const u = new URL(WEB_FALLBACK)
  u.searchParams.set('utm_source', platform)
  u.searchParams.set('utm_medium', 'social')
  u.searchParams.set('utm_campaign', campaignId)
  u.searchParams.set('utm_content', creativeId)
  if (term) u.searchParams.set('utm_term', term)
  u.searchParams.set('campaign_id', campaignId)
  u.searchParams.set('creative_id', creativeId)
  return u.toString()
}

Deno.serve(async (req) => {
  const started = Date.now()
  try {
    const url = new URL(req.url)
    const creativeId = url.searchParams.get('c') ?? url.searchParams.get('creative_id')
    const forceTo    = url.searchParams.get('to')

    if (!creativeId) return Response.redirect(WEB_FALLBACK, 302)

    let { data: creative } = await admin
      .from('marketing_creatives')
      .select('creative_id, campaign_id, platform, utm_source, utm_medium, utm_campaign, utm_content, utm_term, destination_url')
      .eq('creative_id', creativeId)
      .maybeSingle()

    // ---- self-registration path ----
    if (!creative) {
      const campaignId = url.searchParams.get('k')
      const platform   = (url.searchParams.get('p') ?? 'unknown').toLowerCase()
      const audience   = url.searchParams.get('a')
      const style      = url.searchParams.get('s')
      const term       = url.searchParams.get('t') ?? undefined

      if (campaignId) {
        await admin.from('marketing_campaigns').upsert({
          campaign_id: campaignId,
          campaign_name: campaignId,
          audience,
          creative_style: style,
          status: 'active',
        }, { onConflict: 'campaign_id', ignoreDuplicates: true })

        const destination = buildDestination(campaignId, creativeId, platform, term)
        const { data: created } = await admin.from('marketing_creatives').upsert({
          creative_id: creativeId,
          campaign_id: campaignId,
          platform,
          creative_style: style,
          audience,
          utm_source: platform,
          utm_medium: 'social',
          utm_campaign: campaignId,
          utm_content: creativeId,
          utm_term: term,
          tracking_url: url.origin + '/functions/v1/go?c=' + encodeURIComponent(creativeId),
          destination_url: destination,
          status: 'published',
        }, { onConflict: 'creative_id', ignoreDuplicates: true })
          .select('creative_id, campaign_id, platform, utm_source, utm_medium, utm_campaign, utm_content, utm_term, destination_url')
          .maybeSingle()

        creative = created ?? {
          creative_id: creativeId, campaign_id: campaignId, platform,
          utm_source: platform, utm_medium: 'social', utm_campaign: campaignId,
          utm_content: creativeId, utm_term: term, destination_url: destination,
        }
        console.log(JSON.stringify({ evt: 'self_registered', creativeId, campaignId, platform }))
      }
    }

    // Still nothing to attribute to: send the human on their way, log nothing.
    if (!creative) return Response.redirect(WEB_FALLBACK, 302)

    const ua = req.headers.get('user-agent') ?? ''
    const { device, os } = deviceFromUA(ua)
    const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim()
    const day = new Date().toISOString().slice(0, 10)
    const ipHash = ip ? await sha256(`${ip}|${IP_SALT}|${day}`) : null
    const clickId = crypto.randomUUID()

    const { error: logErr } = await admin.from('marketing_clicks').insert({
      click_id:     clickId,
      creative_id:  creative.creative_id,
      campaign_id:  creative.campaign_id,
      utm_source:   creative.utm_source,
      utm_medium:   creative.utm_medium,
      utm_campaign: creative.utm_campaign,
      utm_content:  creative.utm_content,
      utm_term:     creative.utm_term,
      platform:     creative.platform,
      referrer:     req.headers.get('referer'),
      landing_page: creative.destination_url,
      user_agent:   ua.slice(0, 500),
      ip_hash:      ipHash,
      device_type:  device,
      os,
      country:      req.headers.get('cf-ipcountry') ?? req.headers.get('x-vercel-ip-country'),
    })
    if (logErr) console.error('click log failed', logErr.message)

    const referrerPayload = new URLSearchParams({
      utm_source:   creative.utm_source ?? '',
      utm_medium:   creative.utm_medium ?? 'social',
      utm_campaign: creative.utm_campaign ?? '',
      utm_content:  creative.utm_content ?? '',
      click_id:     clickId,
    }).toString()

    let target: string
    if (forceTo === 'web') {
      target = appendParams(creative.destination_url ?? WEB_FALLBACK, { click_id: clickId })
    } else if (device === 'android') {
      // Play Install Referrer API returns this string verbatim on first launch.
      // This is the one deterministic install attribution path available.
      target = `${PLAY_STORE}&referrer=${encodeURIComponent(referrerPayload)}`
    } else if (device === 'ios') {
      // iOS has no referrer equivalent. `ct` gives aggregate campaign data in App Store
      // Connect; per-user matching falls back to the fingerprint window in
      // marketing-attribute.
      target = appendParams(APP_STORE, {
        pt: 'bounty',
        ct: `${creative.campaign_id}__${creative.creative_id}`.slice(0, 100),
        mt: '8',
      })
    } else {
      target = appendParams(creative.destination_url ?? WEB_FALLBACK, { click_id: clickId })
    }

    console.log(JSON.stringify({ evt: 'click', clickId, creativeId, device, ms: Date.now() - started }))
    return new Response(null, {
      status: 302,
      headers: { Location: target, 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    })
  } catch (e) {
    console.error('go handler error', e)
    return Response.redirect(WEB_FALLBACK, 302)
  }
})
