import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let palesa: { token: string; user: any }
const IMG = '/v1/assets/banner-test'
const advert = (over: Record<string, unknown> = {}) => ({
  name: 'December promo', advertiser: 'Vodashop', image: IMG, alt: 'Phones from M999', target: 'url:https://example.com/phones',
  placements: ['home', 'services'], audience: 'all', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: null, sort: 10, enabled: true, ...over,
})
const BROWSER = 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile'
const go = (code: string, ua: string | undefined, ip = '10.0.0.1') =>
  t.server.app.inject({ method: 'GET', url: `/go/${code}`, headers: ua ? { 'user-agent': ua } : {}, remoteAddress: ip })

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  palesa = await t.login(N.palesa)
})
afterAll(() => t.close())

describe('adverts', () => {
  let ad: any
  it('staff create an advert with a banner, a link and a share code', async () => {
    const r = await t.call('POST', '/admin/v1/adverts', advert(), admin)
    expect(r.status).toBe(201)
    ad = r.body
    expect(ad.code).toMatch(/^[a-z0-9]{7}$/)
    expect((await t.call('POST', '/admin/v1/adverts', advert({ image: '' }), admin)).status).toBe(400)
    expect((await t.call('POST', '/admin/v1/adverts', advert({ placements: [] }), admin)).status).toBe(400)
    expect((await t.call('POST', '/admin/v1/adverts', advert({ target: 'url:http://insecure' }), admin)).status).toBe(400)
  })

  it('the app gets live adverts for a place and audience', async () => {
    await t.call('POST', '/admin/v1/adverts', advert({ name: 'Tier 1 only', placements: ['home'], audience: 'tier1' }), admin)
    await t.call('POST', '/admin/v1/adverts', advert({ name: 'Off', enabled: false }), admin)
    const home = (await t.call('GET', '/v1/adverts?placement=home', undefined, lerato.token)).body
    expect(home.map((a: any) => a.id)).toEqual([ad.id])
    expect(home[0]).toEqual({ id: ad.id, advertiser: 'Vodashop', image: IMG, alt: 'Phones from M999', target: 'url:https://example.com/phones' })
    expect((await t.call('GET', '/v1/adverts?placement=news', undefined, lerato.token)).body).toEqual([])
    const palesaHome = (await t.call('GET', '/v1/adverts?placement=home', undefined, palesa.token)).body
    expect(palesaHome.length).toBe(2)
  })

  it('counts views, hits and unique hits from the app and the share link', async () => {
    const ev = (kind: string) => ({ id: ad.id, kind })
    expect((await t.call('POST', '/v1/adverts/events', { events: [ev('view'), ev('view'), ev('tap')] }, lerato.token)).status).toBe(204)
    await t.call('POST', '/v1/adverts/events', { events: [ev('view'), ev('tap'), { id: 'ad-unknown', kind: 'tap' }] }, palesa.token)
    await t.call('POST', '/v1/adverts/events', { events: [ev('tap')] }, lerato.token)

    const r = await go(ad.code, BROWSER)
    expect(r.statusCode).toBe(302)
    expect(r.headers.location).toBe('https://example.com/phones')
    await go(ad.code, BROWSER) // same browser again: a hit, not a new unique one
    await go(ad.code, BROWSER, '10.0.0.2') // another visitor
    await go(ad.code, 'WhatsApp/2.23 A') // link preview: not counted
    await go(ad.code, 'curl/8.4') // scripts: not counted

    const list = (await t.call('GET', '/admin/v1/adverts', undefined, admin)).body
    const stats = list.find((a: any) => a.id === ad.id).stats
    expect(stats).toEqual({ views: 3, uniqueViews: 2, hits: 6, uniqueHits: 4, appHits: 3, linkHits: 3 })

    const report = (await t.call('GET', `/admin/v1/adverts/${ad.id}/stats?days=7`, undefined, admin)).body
    expect(report.days.length).toBe(7)
    expect(report.totals).toEqual(stats)
    expect(report.days.at(-1)).toMatchObject({ views: 3, hits: 6, uniqueHits: 4 })
  })

  it('links to an app screen show the banner with "Open in the app"; ended links say so', async () => {
    const a = (await t.call('POST', '/admin/v1/adverts', advert({ name: 'LEC', target: 'lec' }), admin)).body
    const r = await go(a.code, BROWSER)
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/html')
    expect(r.body).toContain(`moqoqo://ad/${a.id}`)
    expect(r.body).toContain(IMG)
    expect((await t.call('GET', `/v1/adverts/${a.id}`, undefined, lerato.token)).body.target).toBe('lec')

    await t.call('PUT', `/admin/v1/adverts/${a.id}`, advert({ name: 'LEC', target: 'lec', enabled: false }), admin)
    const ended = await go(a.code, BROWSER)
    expect(ended.statusCode).toBe(404)
    expect(ended.body).toContain('This advert has ended')
    expect((await t.call('GET', `/v1/adverts/${a.id}`, undefined, lerato.token)).status).toBe(404)
  })

  it('deleting an advert removes its counts', async () => {
    expect((await t.call('DELETE', `/admin/v1/adverts/${ad.id}`, undefined, admin)).status).toBe(204)
    expect((await t.call('GET', `/admin/v1/adverts/${ad.id}/stats`, undefined, admin)).status).toBe(404)
  })
})
