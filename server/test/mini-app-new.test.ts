import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestServer, type TestServer } from './helpers'

// Portal › Branding: how long a mini app's "New" tag shows (a date, off, or the app's default), sent to the apps in config.

let t: TestServer
let admin: string
beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
})
afterAll(() => t.close())

describe('mini app New until', () => {
  it('sets a date or off, clears back to the default, rejects bad dates, and is audited', async () => {
    const set = (id: string, until: string | null) => t.call('PUT', `/admin/v1/branding/mini-apps/${id}/new`, { until }, admin)
    expect((await set('rides', '2027-01-31')).body.miniAppNew).toMatchObject({ rides: '2027-01-31' })
    expect((await set('ecosure', 'off')).body.miniAppNew).toMatchObject({ rides: '2027-01-31', ecosure: 'off' })
    expect((await set('rides', '2027-02-30')).status).toBe(400)
    expect((await set('rides', 'soon')).status).toBe(400)
    expect((await set('not-an-app', '2027-01-31')).status).toBe(400)

    const config = (await t.call('GET', '/v1/app-config')).body
    expect(config.branding.miniAppNew).toEqual({ rides: '2027-01-31', ecosure: 'off' })

    expect((await set('ecosure', null)).body.miniAppNew).toEqual({ rides: '2027-01-31' })
    const audit = (await t.call('GET', '/admin/v1/audit?limit=20', undefined, admin)).body
    const actions = (audit.items ?? audit).map((a: any) => a.action)
    expect(actions).toContain('branding.mini_app_new')
  })
})
