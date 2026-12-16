import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppStoreStats, parseAppStoreSales, parsePlayInstalls, type StoreSource } from '../src/gateways/stores'
import { activityIdle } from '../src/services/appAnalytics'
import { N, startTestServer, type TestServer } from './helpers'

// App analytics (downloads, installs, usage, sign-ins, app performance), EcoSure's numbers, and staff accounts,
// including EcoSure staff who can use EcoSure only.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let failPlay = false
const play: StoreSource = {
  store: 'play',
  async days(from, to) {
    if (failPlay) throw new Error('HTTP 403')
    const today = to
    return [
      { app: 'customer', day: today, downloads: 40, uninstalls: 2 },
      { app: 'ecosure', day: today, downloads: 7, uninstalls: 0 },
      { app: 'customer', day: from, downloads: 10, uninstalls: null },
    ]
  },
}

const events = (installId: string, list: any[], token?: string, over: Record<string, unknown> = {}) =>
  t.call('POST', '/v1/analytics/events', { app: 'customer', platform: 'android', appVersion: '1.2.0', installId, events: list, ...over }, token)
const now = () => new Date().toISOString()

beforeAll(async () => {
  t = await startTestServer({ stores: [play] })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
})
afterAll(() => t.close())

describe('store reports', () => {
  it('reads Google Play installs reports (UTF-16) and App Store sales reports (gzipped TSV)', async () => {
    const csv = 'Date,Package Name,Daily Device Installs,Daily Device Uninstalls,Daily User Installs,Daily User Uninstalls\n2026-11-20,com.ecocashsuper.app,30,1,25,1\n2026-11-21,com.ecocashsuper.app,12,0,10,\n'
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')])
    expect(parsePlayInstalls(utf16, 'customer')).toEqual([
      { app: 'customer', day: '2026-11-20', downloads: 25, uninstalls: 1 },
      { app: 'customer', day: '2026-11-21', downloads: 10, uninstalls: null },
    ])
    const tsv = 'Provider\tSKU\tProduct Type Identifier\tUnits\tApple Identifier\n' +
      'APPLE\tECO\t1F\t9\t111\nAPPLE\tECO\t7F\t50\t111\nAPPLE\tECO\t1F\t3\t111\nAPPLE\tSURE\t1F\t4\t222\nAPPLE\tOTHER\t1F\t8\t999\n'
    expect(parseAppStoreSales(tsv, '2026-11-20', { customer: '111', ecosure: '222' })).toEqual([
      { app: 'customer', day: '2026-11-20', downloads: 12, uninstalls: null },
      { app: 'ecosure', day: '2026-11-20', downloads: 4, uninstalls: null },
    ])
    // The App Store client unzips the report; a day without a report (404) is skipped.
    const { generateKeyPairSync } = await import('node:crypto')
    const { writeFileSync, mkdtempSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'asc-'))
    const keyFile = join(dir, 'AuthKey.p8')
    writeFileSync(keyFile, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const seen: string[] = []
    const fake = (async (url: string, init: any) => {
      seen.push(init.headers.authorization.split('.').length === 3 ? 'jwt' : 'no-jwt')
      return url.includes('2026-11-21') ? new Response('', { status: 404 }) : new Response(gzipSync(tsv))
    }) as unknown as typeof fetch
    const asc = new AppStoreStats({ keyId: 'K', issuerId: 'I', keyFile, vendorNumber: 'V', appleIds: { customer: '111' } }, fake)
    expect(await asc.days('2026-11-20', '2026-11-21')).toEqual([{ app: 'customer', day: '2026-11-20', downloads: 12, uninstalls: null }])
    expect(seen).toEqual(['jwt', 'jwt'])
  })
})

describe('app analytics', () => {
  it('records app events, signed in or not, and keeps no ids in screen names', async () => {
    expect((await events('install-aaaa1', [{ type: 'launch', name: 'cold', ms: 1800, at: now() }])).status).toBe(204)
    expect((await events('install-aaaa1', [
      { type: 'screen', name: '/ecosure/claims', at: now() },
      { type: 'screen', name: '/chat/[id]', at: now() },
      { type: 'error', name: 'TypeError: x is undefined for 62000021123', at: now() },
    ], lerato.token)).status).toBe(204)
    await events('install-bbbb2', [{ type: 'launch', name: 'cold', ms: 900, at: now() }, { type: 'screen', name: '/society', at: now() }], undefined, { platform: 'ios' })
    expect((await events('x', [{ type: 'launch', name: 'cold', at: now() }])).status).toBe(400) // install id too short
    expect((await events('install-cccc3', [{ type: 'bad', name: 'x', at: now() }])).status).toBe(400)
    const [row] = await t.server.db.query<{ name: string; user_id: string }>(`SELECT name, user_id FROM app_events WHERE type = 'error'`)
    expect(row).toEqual({ name: 'TypeError: x is undefined for …', user_id: lerato.user.id })
  })

  it('reports downloads from the store, installs, usage, sign-ins and performance', async () => {
    await t.call('GET', '/v1/me', undefined, lerato.token)
    await activityIdle()
    await t.call('POST', '/v1/auth/login', { msisdn: N.lerato, pin: '0000', app: 'customer' }) // a refused sign-in

    // Before syncing: no store rows, so first opens stand in.
    let r = (await t.call('GET', '/admin/v1/app-analytics?days=30', undefined, admin)).body
    expect(r.downloads).toMatchObject({ source: 'first_opens', play: { current: 1 }, appStore: { current: 1 } })
    expect(r.downloads.stores).toEqual([
      { store: 'play', connected: true, lastSync: null },
      { store: 'app_store', connected: false, lastSync: null },
    ])

    const status = (await t.call('POST', '/admin/v1/app-analytics/sync-stores', {}, admin)).body
    expect(status[0]).toMatchObject({ store: 'play', lastSync: { ok: true, rows: 3 } })
    r = (await t.call('GET', '/admin/v1/app-analytics?days=30', undefined, admin)).body
    expect(r.downloads).toMatchObject({ source: 'store', play: { current: 57 }, appStore: { current: 0 } })
    expect((await t.call('GET', '/admin/v1/app-analytics?days=30&app=ecosure', undefined, admin)).body.downloads.play.current).toBe(7)

    expect(r.installs).toMatchObject({ firstOpens: { current: 2 }, android: 1, ios: 1 })
    expect(r.usage).toMatchObject({ dau: 1, mau: 1, stickiness: 1 })
    expect(r.usage.screens.map((s: any) => s.name)).toEqual(expect.arrayContaining(['/ecosure/claims', '/chat/[id]', '/society']))
    expect(r.usage.miniApps.map((m: any) => m.name)).toEqual(expect.arrayContaining(['EcoSure', 'Mekhatlo']))
    expect(r.signIns.total.current).toBeGreaterThanOrEqual(1)
    expect(r.signIns.failed.current).toBeGreaterThanOrEqual(1)
    expect(r.performance).toMatchObject({ errorFreeUsers: 0.5, launchMs: { p50: expect.any(Number), p95: expect.any(Number) }, errors: [{ count: 1, people: 1 }] })

    // A store that fails keeps its numbers and shows the error.
    failPlay = true
    const failed = (await t.call('POST', '/admin/v1/app-analytics/sync-stores', {}, admin)).body
    expect(failed[0].lastSync).toMatchObject({ ok: false, error: 'HTTP 403' })
    expect((await t.call('GET', '/admin/v1/app-analytics?days=30', undefined, admin)).body.downloads.play.current).toBe(57)
  })

  it('EcoSure has its own numbers', async () => {
    const e = (await t.call('GET', '/admin/v1/ecosure/analytics?days=30', undefined, admin)).body
    expect(e).toMatchObject({ days: 30, policies: { active: expect.any(Number) }, claims: { checks: { clear: 0, review: 0, concern: 0 } }, app: { downloads: 7 } })
    expect(e.lapse.byStage.map((s: any) => s.stage)).toEqual(['due_soon', 'grace', 'last_call', 'lapsed'])
  })
})

describe('staff accounts', () => {
  let ecosure: { token: string }
  let staffId: string

  it('admins create staff accounts; the password is shown once', async () => {
    const r = await t.call('POST', '/admin/v1/staff', { email: 'Claims@EcoSure.test', name: 'Mpho Claims', role: 'ecosure' }, admin)
    expect(r.status).toBe(201)
    expect(r.body.account).toMatchObject({ email: 'claims@ecosure.test', role: 'ecosure', disabledAt: null })
    expect(r.body.password.length).toBeGreaterThanOrEqual(12)
    staffId = r.body.account.id
    expect((await t.call('POST', '/admin/v1/staff', { email: 'claims@ecosure.test', name: 'Again', role: 'support' }, admin)).status).toBe(409)
    const login = await t.call('POST', '/admin/v1/login', { email: 'claims@ecosure.test', password: r.body.password })
    expect(login.body.admin.role).toBe('ecosure')
    ecosure = login.body
  })

  it('EcoSure staff can work on EcoSure and nothing else', async () => {
    expect((await t.call('GET', '/admin/v1/ecosure/claims', undefined, ecosure.token)).status).toBe(200)
    expect((await t.call('GET', '/admin/v1/ecosure/analytics', undefined, ecosure.token)).status).toBe(200)
    expect((await t.call('GET', '/admin/v1/me', undefined, ecosure.token)).body.role).toBe('ecosure')
    // Writes on EcoSure are allowed (unlike read-only support): here a content change.
    const content = (await t.call('GET', '/v1/ecosure/content')).body
    expect((await t.call('PUT', '/admin/v1/ecosure/content', content, ecosure.token)).status).toBe(200)
    for (const path of ['/admin/v1/users', '/admin/v1/transactions', '/admin/v1/app-analytics', '/admin/v1/staff', '/admin/v1/audit']) {
      expect((await t.call('GET', path, undefined, ecosure.token)).status, path).toBe(403)
    }
    expect((await t.call('POST', '/admin/v1/staff', { email: 'x@y.test', name: 'Xy', role: 'admin' }, ecosure.token)).status).toBe(403)
  })

  it('a reset signs the account out; a closed account cannot sign in', async () => {
    const reset = await t.call('POST', `/admin/v1/staff/${staffId}/reset-password`, {}, admin)
    expect(reset.body.password).toBeTruthy()
    expect((await t.call('GET', '/admin/v1/me', undefined, ecosure.token)).status).toBe(401)
    const list = (await t.call('POST', `/admin/v1/staff/${staffId}/disable`, {}, admin)).body
    expect(list.find((a: any) => a.id === staffId).disabledAt).toBeTruthy()
    expect((await t.call('POST', '/admin/v1/login', { email: 'claims@ecosure.test', password: reset.body.password })).status).toBe(401)
    const me = (await t.call('GET', '/admin/v1/me', undefined, admin)).body
    expect((await t.call('POST', `/admin/v1/staff/${me.id}/disable`, {}, admin)).status).toBe(400)
  })
})
