// Fallback place lookup for agent-api, used only when Photon gives no answer.
//
// Why (2026-12-30, first production call): a search for "Washington, DC" came
// back place_not_found because the Photon lookup from the function returned
// nothing usable. Search by coordinates worked. Bounty's markets are the DC
// area and Baltimore, so their common place names resolve here even when the
// outside service doesn't.
//
// Points are approximate town centres, good enough for a radius search.
// They are never sent to bounty-checkout as a post's location (see
// createCheckoutLink), because a post needs its real address.

import type { GeocodeHit } from './logic.ts'

type Place = [names: string[], state: string, lat: number, lng: number]

// [names, state, latitude, longitude]
const PLACES: Place[] = [
  [['washington', 'washington dc', 'dc', 'district of columbia'], 'DC', 38.9072, -77.0369],
  [['baltimore', 'baltimore city'], 'MD', 39.2904, -76.6122],
  [['silver spring'], 'MD', 38.9907, -77.0261],
  [['takoma park'], 'MD', 38.9779, -77.0075],
  [['bethesda'], 'MD', 38.9847, -77.0947],
  [['rockville'], 'MD', 39.084, -77.1528],
  [['gaithersburg'], 'MD', 39.1434, -77.2014],
  [['germantown'], 'MD', 39.1732, -77.2717],
  [['wheaton'], 'MD', 39.0398, -77.0553],
  [['hyattsville'], 'MD', 38.9559, -76.9455],
  [['college park'], 'MD', 38.9807, -76.9369],
  [['greenbelt'], 'MD', 39.0046, -76.8755],
  [['laurel'], 'MD', 39.0993, -76.8483],
  [['bowie'], 'MD', 38.9426, -76.7302],
  [['largo'], 'MD', 38.8976, -76.8303],
  [['upper marlboro'], 'MD', 38.8159, -76.7497],
  [['oxon hill'], 'MD', 38.8034, -76.9897],
  [['waldorf'], 'MD', 38.6246, -76.9391],
  [['columbia'], 'MD', 39.2037, -76.861],
  [['ellicott city'], 'MD', 39.2673, -76.7983],
  [['catonsville'], 'MD', 39.2721, -76.7319],
  [['towson'], 'MD', 39.4015, -76.6019],
  [['owings mills'], 'MD', 39.4195, -76.7803],
  [['dundalk'], 'MD', 39.2507, -76.5205],
  [['glen burnie'], 'MD', 39.1626, -76.6247],
  [['annapolis'], 'MD', 38.9784, -76.4922],
  [['arlington'], 'VA', 38.8816, -77.091],
  [['alexandria'], 'VA', 38.8048, -77.0469],
  [['falls church'], 'VA', 38.8823, -77.1711],
  [['fairfax'], 'VA', 38.8462, -77.3064],
  [['mclean'], 'VA', 38.9339, -77.1773],
  [['reston'], 'VA', 38.9586, -77.357],
]

const STATE_WORDS: Record<string, string> = { md: 'MD', maryland: 'MD', va: 'VA', virginia: 'VA', dc: 'DC', 'd.c.': 'DC' }

/** "Silver Spring, MD 20910" -> Silver Spring. Null when no listed place matches. */
export function findKnownPlace(text: string): GeocodeHit | null {
  const original = String(text ?? '')
  // A street address names its street first ("10300 Baltimore Ave, Beltsville"):
  // only the parts after the street can name the town.
  const isStreet = /^\s*\d+[a-z]?\s+\S/i.test(original)
  const raw = original.toLowerCase().replace(/\d{5}(-\d{4})?/g, ' ').replace(/[^a-z.\s,]/g, ' ')
  let parts = raw.split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (isStreet) {
    if (parts.length < 2) return null
    parts = parts.slice(1)
  }
  const words = parts.join(' ').replace(/\s+/g, ' ').trim()
  const stateHint = Object.entries(STATE_WORDS).find(([w]) => new RegExp(`(^|[\\s,])${w.replace('.', '\\.')}$`).test(words))?.[1] ?? null
  // Another state named at the end ("Arlington, TX") is not one of ours.
  const lastPart = parts[parts.length - 1] ?? ''
  if (!stateHint && parts.length > 1 && /^[a-z]{2}$/.test(lastPart)) return null
  for (const [names, state, lat, lng] of PLACES) {
    if (stateHint && stateHint !== state) continue
    const hit = names.some((n) => parts.some((p) => p === n || p.startsWith(n + ' ')) || words === n || words.startsWith(n + ' '))
    if (hit) {
      const title = names[0].replace(/\b\w/g, (c) => c.toUpperCase())
      return { latitude: lat, longitude: lng, label: state === 'DC' ? 'Washington, DC' : `${title}, ${state}`, zip_code: null, neighborhood: null, approximate: true }
    }
  }
  return null
}
