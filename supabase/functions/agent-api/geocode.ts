// Place lookup for agent-api: turns "Silver Spring, MD", "21201" or a street
// address into a point. Tries Photon (OpenStreetMap, as the website's
// autocomplete uses), then the US Census geocoder for street addresses, then
// a short list of DC-area and Baltimore places. Never throws: no answer is null.

import type { GeocodeHit } from './logic.ts'
import { findKnownPlace } from './places.ts'

const TIMEOUT_MS = 3000
const JUNK = ['bus_stop', 'bicycle_rental', 'platform', 'stop_position', 'station', 'charging_station', 'parking_entrance']

// Kept in step with bounty-checkout/index.ts: Photon needs "Road", not "rd".
const STREET_WORDS: Record<string, string> = {
  st: 'Street', rd: 'Road', ave: 'Avenue', av: 'Avenue', blvd: 'Boulevard', dr: 'Drive',
  ln: 'Lane', ct: 'Court', pl: 'Place', ter: 'Terrace', terr: 'Terrace', pkwy: 'Parkway',
  hwy: 'Highway', cir: 'Circle', sq: 'Square',
}

export function expandAddress(q: string): string {
  return q
    .replace(/\./g, '')
    .replace(/,/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => STREET_WORDS[w.toLowerCase()] ?? w)
    .join(' ')
}

export async function geocodePlace(text: string): Promise<GeocodeHit | null> {
  const first = await lookup(text.trim())
  if (first) return first
  // Photon matches a bare ZIP code poorly; a second try names the country.
  if (/^\d{5}$/.test(text.trim())) {
    const second = await lookup(`${text.trim()} United States`)
    if (second) return second
  }
  // Photon refuses calls from Supabase (403 on production, 2026-12-30), so a
  // street address goes to the US Census geocoder, which has no key and no
  // usage fee. That gives an agent's in-person post a real map point, so
  // nearby helpers are told about it.
  if (looksLikeStreetAddress(text)) {
    const census = await censusLookup(text.trim())
    if (census) return census
  }
  // Still nothing: the DC-area and Baltimore place list (search only).
  return findKnownPlace(text)
}

/** "8500 Colesville Rd, Silver Spring, MD" yes; "Silver Spring, MD" or "20910" no. */
export function looksLikeStreetAddress(text: string): boolean {
  return /^\s*\d+[a-z]?\s+\S+/i.test(text) && !/^\s*\d{5}(-\d{4})?\s*$/.test(text)
}

async function censusLookup(address: string): Promise<GeocodeHit | null> {
  const url =
    'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=' +
    encodeURIComponent(address.slice(0, 200))
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5000)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Bounty agent-api (support@bountyfinder.app)' } })
    if (!res.ok) {
      console.warn('[agent-api] census refused', { status: res.status })
      return null
    }
    return pickCensusMatch(await res.json())
  } catch (e) {
    console.warn('[agent-api] census failed', { message: (e as Error)?.message })
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The first address match of a Census onelineaddress answer, or null. */
export function pickCensusMatch(data: any): GeocodeHit | null {
  const m = data?.result?.addressMatches?.[0]
  const lng = Number(m?.coordinates?.x)
  const lat = Number(m?.coordinates?.y)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  const c = m?.addressComponents ?? {}
  const city = typeof c.city === 'string' ? c.city.toLowerCase().replace(/\b\w/g, (x: string) => x.toUpperCase()) : null
  return {
    latitude: lat,
    longitude: lng,
    label: [city, typeof c.state === 'string' ? c.state : null].filter(Boolean).join(', ') || null,
    zip_code: /^\d{5}$/.test(String(c.zip ?? '')) ? String(c.zip) : null,
    neighborhood: null,
  }
}

async function lookup(q: string): Promise<GeocodeHit | null> {
  if (q.length < 2) return null
  const url = 'https://photon.komoot.io/api/?limit=10&lang=en&lat=38.9072&lon=-77.0369&q=' + encodeURIComponent(expandAddress(q))
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    // Photon's public instance asks callers to identify themselves; same form as geocode-bounties.
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Bounty agent-api (support@bountyfinder.app)' } })
    if (!res.ok) {
      console.warn('[agent-api] photon refused', { status: res.status })
      return null
    }
    const data = await res.json()
    const zip = /^\s*(\d{5})\b/.exec(q)?.[1]
    const usable = (data?.features ?? []).filter(
      (f: any) =>
        f?.properties?.countrycode === 'US' &&
        !['country'].includes(f?.properties?.type) &&
        !JUNK.includes(f?.properties?.osm_value) &&
        Array.isArray(f?.geometry?.coordinates)
    )
    const hit = (zip && usable.find((f: any) => f.properties.postcode === zip)) || usable[0]
    if (!hit) {
      console.warn('[agent-api] photon had no usable US hit', { features: (data?.features ?? []).length })
      return null
    }
    const [lon, lat] = hit.geometry.coordinates
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
    const p = hit.properties ?? {}
    const hood = String(p.locality ?? p.district ?? '').replace(/[<>]/g, '').trim().slice(0, 120)
    const label = [p.name, p.city && p.city !== p.name ? p.city : null, p.state].filter(Boolean).join(', ') || null
    return {
      latitude: lat,
      longitude: lon,
      label,
      zip_code: /^\d{5}$/.test(p.postcode ?? '') ? p.postcode : null,
      neighborhood: hood && !/^ward\s+\d+$/i.test(hood) ? hood : null,
    }
  } catch (e) {
    console.warn('[agent-api] photon failed', { message: (e as Error)?.message })
    return null
  } finally {
    clearTimeout(timer)
  }
}
