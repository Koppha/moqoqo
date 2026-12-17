// Typed place search for Rides ("Where to?" and the pickup box).
//
// First EcoCash's own places: the passenger's Home/Work, their recent drop-offs, the portal's popular places and the
// map's agents, merchants and ATMs. Then, if switched on in the portal (off by default), a geocoder through this
// server as a proxy: OSM Nominatim by default, Lesotho only (countrycodes=ls), with an identifying User-Agent, at most
// one request a second for the whole server, and cached. Only the search text and a rough location bias (2 decimals,
// about 1 km) are sent: never the passenger's name, number or id. A key-based provider can replace `nominatim` later.
import type { RidePlace, RidePlaceSearch, RidePlaceSuggestion, RidePoint } from '../../../shared/api'
import type { Queryable } from '../db/index'
import { getRideSettings } from './rides'
import type { UserRow } from './users'

const MIN_REMOTE_CHARS = 3
const MAX_ITEMS = 12
const CACHE_MS = 24 * 3_600_000
const CACHE_MAX = 500
const TIMEOUT_MS = 4_000
/** Nominatim's usage policy: at most 1 request per second. */
const MIN_GAP_MS = 1_000
/** Identify the app, as Nominatim requires. GEOCODE_USER_AGENT can add a contact address; no user details ever. */
const userAgent = () => process.env.GEOCODE_USER_AGENT?.trim() || 'EcoCashSuperApp-Rides/1.0 (place search proxy)'

const cache = new Map<string, { at: number; items: RidePlaceSuggestion[] }>()
let lastCall = 0
let queue: Promise<unknown> = Promise.resolve()

/** For tests. */
export function resetPlaceSearch() {
  cache.clear()
  lastCall = 0
  queue = Promise.resolve()
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
function matches(text: string, q: string): boolean {
  const t = norm(text)
  return norm(q).split(' ').every((w) => t.includes(w))
}

/** Waits its turn so the server never calls the geocoder more than once a second. */
function throttled<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = lastCall + MIN_GAP_MS - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastCall = Date.now()
    return fn()
  })
  queue = run.catch(() => {})
  return run
}

async function nominatim(url: string, q: string, near: RidePoint | null): Promise<RidePlaceSuggestion[]> {
  const u = new URL(url)
  u.searchParams.set('q', q)
  u.searchParams.set('format', 'jsonv2')
  u.searchParams.set('countrycodes', 'ls')
  u.searchParams.set('limit', '6')
  u.searchParams.set('accept-language', 'en')
  if (near) {
    // A soft bias around a rough location (not bounded: other parts of Lesotho still match).
    const d = 0.25
    u.searchParams.set('viewbox', `${near.lng - d},${near.lat + d},${near.lng + d},${near.lat - d}`)
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(u.toString(), { headers: { 'User-Agent': userAgent(), Accept: 'application/json' }, signal: ctrl.signal })
    if (!res.ok) throw new Error(`geocoder ${res.status}`)
    const rows = (await res.json()) as { display_name?: string; name?: string; lat?: string; lon?: string }[]
    return (Array.isArray(rows) ? rows : [])
      .map((r) => {
        const full = String(r.display_name ?? '')
        const name = String(r.name || full.split(',')[0] || '').trim()
        const out: RidePlaceSuggestion = { name: name.slice(0, 120), lat: Number(r.lat), lng: Number(r.lon), source: 'search' }
        const detail = full.split(',').slice(1, 3).join(',').trim()
        if (detail) out.detail = detail.slice(0, 120)
        return out
      })
      .filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lng))
  } finally {
    clearTimeout(timer)
  }
}

export async function searchPlaces(q: Queryable, me: UserRow, text: string, near: RidePoint | null): Promise<RidePlaceSearch> {
  const s = await getRideSettings(q)
  const query = text.trim().slice(0, 100)
  const items: RidePlaceSuggestion[] = []
  const seen = new Set<string>()
  const add = (p: RidePlace, source: RidePlaceSuggestion['source'], detail?: string) => {
    const key = `${norm(p.name)}|${Number(p.lat).toFixed(3)}|${Number(p.lng).toFixed(3)}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({ name: p.name, lat: Number(p.lat), lng: Number(p.lng), source, ...(detail ? { detail } : {}) })
  }
  const saved = await q.query<{ kind: string; name: string; lat: number; lng: number }>('SELECT kind, name, lat, lng FROM ride_saved_places WHERE user_id = $1', [me.id])
  for (const p of saved) if (!query || matches(`${p.kind} ${p.name}`, query)) add(p, 'saved', p.kind === 'home' ? 'Home' : 'Work')
  const recent = await q.query<{ name: string; lat: number; lng: number }>(
    `SELECT drop_name AS name, drop_lat AS lat, drop_lng AS lng FROM (
       SELECT DISTINCT ON (drop_name) drop_name, drop_lat, drop_lng, created_at FROM rides WHERE passenger_id = $1 AND status = 'completed' ORDER BY drop_name, created_at DESC
     ) x ORDER BY created_at DESC LIMIT 10`, [me.id])
  for (const p of recent) if (!query || matches(p.name, query)) add(p, 'recent')
  for (const p of s.places) if (!query || matches(p.name, query)) add(p, 'popular')
  if (query) {
    const map = await q.query<{ name: string; address: string; lat: number; lng: number }>(`SELECT name, address, lat, lng FROM places WHERE enabled ORDER BY name LIMIT 2000`)
    for (const p of map) if (matches(`${p.name} ${p.address}`, query)) add(p, 'map', p.address)
  }

  const out: RidePlaceSearch = { items: items.slice(0, MAX_ITEMS), searched: false }
  if (!s.geocodeEnabled || norm(query).length < MIN_REMOTE_CHARS) return out
  out.searched = true
  // Only a rough location leaves the server (about 1 km), and only to bias results.
  const rough = near && Number.isFinite(near.lat) && Number.isFinite(near.lng) ? { lat: Math.round(near.lat * 100) / 100, lng: Math.round(near.lng * 100) / 100 } : null
  const key = `${s.geocodeProvider}|${s.geocodeUrl}|${norm(query)}|${rough ? `${rough.lat},${rough.lng}` : ''}`
  let remote = cache.get(key)
  if (!remote || Date.now() - remote.at > CACHE_MS) {
    try {
      const found = await throttled(() => nominatim(s.geocodeUrl, query, rough))
      remote = { at: Date.now(), items: found }
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
      cache.set(key, remote)
    } catch {
      out.searchFailed = true
      return out
    }
  }
  for (const p of remote.items) add(p, 'search', p.detail)
  out.items = items.slice(0, MAX_ITEMS + 6)
  return out
}
