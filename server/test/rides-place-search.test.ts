import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { resetPlaceSearch } from '../src/services/placeSearch'
import { N, startTestServer, type TestServer } from './helpers'

// The Rides place search proxy. No live network: fetch is mocked.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
const search = (q: string, extra = '') => t.call('GET', `/v1/rides/places/search?q=${encodeURIComponent(q)}${extra}`, undefined, lerato.token)

const NOMINATIM = [
  { display_name: 'Lancers Inn, Kingsway, Maseru, Lesotho', name: 'Lancers Inn', lat: '-29.3112', lon: '27.4826' },
  { display_name: 'Broken', lat: 'x', lon: 'y' },
]

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
})
afterEach(() => {
  vi.unstubAllGlobals()
  resetPlaceSearch()
})
afterAll(() => t.close())

async function setGeocode(on: boolean) {
  const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
  const r = await t.call('PUT', '/admin/v1/rides/settings', { ...s, geocodeEnabled: on }, admin)
  expect(r.status).toBe(200)
}

describe('place search', () => {
  it('matches EcoCash’s own places, and is off for the geocoder by default', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
    expect(s).toMatchObject({ geocodeEnabled: false, geocodeProvider: 'nominatim', geocodeUrl: 'https://nominatim.openstreetmap.org/search' })
    await t.call('PUT', '/v1/rides/places/home', { name: 'Ha Thetsane house', lat: -29.36, lng: 27.52 }, lerato.token)
    const r = (await search('pioneer')).body
    expect(r).toMatchObject({ searched: false })
    expect(r.items[0]).toMatchObject({ name: 'Pioneer Mall', source: 'popular' })
    expect((await search('home')).body.items[0]).toMatchObject({ name: 'Ha Thetsane house', source: 'saved' })
    expect((await search('')).body.items.length).toBeGreaterThan(5) // everything when nothing is typed
    expect(fetch).not.toHaveBeenCalled()
  })

  it('asks the geocoder (Lesotho only, identifying User-Agent, no user details), and caches', async () => {
    await setGeocode(true)
    const fetch = vi.fn(async () => new Response(JSON.stringify(NOMINATIM), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    const r = (await search('lancers inn', '&lat=-29.31234&lng=27.48567')).body
    expect(r.searched).toBe(true)
    expect(r.items).toContainEqual({ name: 'Lancers Inn', lat: -29.3112, lng: 27.4826, source: 'search', detail: 'Kingsway, Maseru' })
    expect(r.items.some((x: any) => x.name === 'Broken')).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe('https://nominatim.openstreetmap.org/search')
    expect(u.searchParams.get('countrycodes')).toBe('ls')
    expect(u.searchParams.get('q')).toBe('lancers inn')
    expect(u.searchParams.get('viewbox')).toContain('27.24') // rough: rounded to 2 decimals before the bias
    expect(url).not.toContain('48567')
    expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/EcoCash/)
    // Nothing about the passenger leaves the server.
    const sent = JSON.stringify([url, init])
    for (const secret of [N.lerato, N.lerato.slice(4), lerato.user.id, lerato.user.name]) expect(sent).not.toContain(secret)
    // Cached: the same search doesn't call again.
    await search('Lancers  Inn', '&lat=-29.31234&lng=27.48567')
    expect(fetch).toHaveBeenCalledTimes(1)
    // Too short for the geocoder.
    expect((await search('la')).body.searched).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('a geocoder failure still returns EcoCash’s own places', async () => {
    await setGeocode(true)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503 })))
    const r = (await search('maseru mall')).body
    expect(r).toMatchObject({ searched: true, searchFailed: true })
    expect(r.items[0]).toMatchObject({ name: 'Maseru Mall', source: 'popular' })
  })

  it('the settings change is audited, and the address must be https', async () => {
    const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
    expect((await t.call('PUT', '/admin/v1/rides/settings', { ...s, geocodeUrl: 'http://example.com/search' }, admin)).status).toBe(400)
    await setGeocode(false)
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('place search off')
  })
})
