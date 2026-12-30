// Place lookup for agent-api: turns "Silver Spring, MD", "21201" or a street
// address into a point. Same source as the website's address autocomplete and
// bounty-checkout's fallback (Photon / OpenStreetMap), US only, biased to the
// DMV. Never throws: no answer is null.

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
  // Photon unreachable or empty: the DC-area and Baltimore place list.
  return findKnownPlace(text)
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
