import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MockEcoCashServices } from '../src/gateways/ecocash'
import { N, startTestServer, type TestServer } from './helpers'

// Bundle catalogue: menus and bundles (pricePlanCode) set in the portal; customers buy through the Bundles service.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
const services = new MockEcoCashServices()
const catalogue = async () => (await t.call('GET', '/v1/bundles', undefined, lerato.token)).body
const node = (body: Record<string, unknown>) => t.call('POST', '/admin/v1/bundles', { sort: 10, enabled: true, ...body }, admin)
const buy = (bundle: string) => t.call('POST', '/v1/services/svc-bundles/submit', { values: { number: '62555010', bundle }, pin: '1234', clientId: crypto.randomUUID() }, lerato.token)

beforeAll(async () => {
  t = await startTestServer({ services })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
})
afterAll(() => t.close())

describe('Bundle catalogue', () => {
  it('shows enabled menus with bundles; empty menus are left out', async () => {
    const c = await catalogue()
    expect(c.serviceId).toBe('svc-bundles')
    const names = c.menu.map((m: any) => m.name.en)
    expect(names).toEqual(['Re Moja Summer', 'Data', 'Calling']) // SMS, Unlimited Data… have no bundles yet
    // Calling shows Monthly only: Daily and Weekly have no bundles yet.
    const calling = c.menu[2]
    expect(calling.children.map((m: any) => m.name.en)).toEqual(['Monthly'])
    expect(calling.children[0].children.map((b: any) => `M${b.price} for ${b.name.en}`)).toEqual([
      'M150 for NGN Nchoathi', 'M250 for GSM Nchoathi', 'M200 for 1450 Minutes', 'M250 for 1900 Minutes', 'M300 for 2410 Minutes',
    ])
    const day = c.menu[1].children[0].children[0]
    expect(day.name.en).toBe('Day Bundles')
    expect(day.children.map((b: any) => [b.name.en, b.price, b.pricePlanCode])[0]).toEqual(['20MB', 2, 'TBC-DATA-DAY-20MB'])
  })

  it('buying sends the pricePlanCode to EcoCash at the catalogue price', async () => {
    const r = await buy('TBC-DATA-DAY-200MB')
    expect(r.status).toBe(200)
    expect(r.body.transaction).toMatchObject({ amount: -8 })
    expect(r.body.lines).toContainEqual({ label: 'Bundle', value: '200MB' })
    expect(services.calls.at(-1)).toMatchObject({ code: 'BUNDLE', values: { number: '62555010', bundle: 'TBC-DATA-DAY-200MB' }, amountCents: 800 })
    expect((await buy('NOT-A-PLAN')).status).toBe(400)
  })

  it('staff add menus and bundles; price plan codes are unique; switched-off bundles can’t be bought', async () => {
    const menu = await node({ parentId: 'bm-calling', kind: 'menu', name: { en: 'Daily calls', st: '' } })
    expect(menu.status).toBe(201)
    const b = await node({ parentId: menu.body.id, kind: 'bundle', name: { en: '30 minutes', st: '' }, pricePlanCode: 'PP-CALL-30', price: 7 })
    expect(b.body).toMatchObject({ pricePlanCode: 'PP-CALL-30', price: 7 })
    expect((await node({ parentId: menu.body.id, kind: 'bundle', name: { en: 'Copy', st: '' }, pricePlanCode: 'PP-CALL-30', price: 3 })).status).toBe(409)
    expect((await node({ parentId: b.body.id, kind: 'bundle', name: { en: 'Inside a bundle', st: '' }, pricePlanCode: 'PP-X', price: 3 })).status).toBe(400)
    expect((await catalogue()).menu.map((m: any) => m.name.en)).toContain('Calling')
    expect((await buy('PP-CALL-30')).status).toBe(200)

    const off = await t.call('PUT', `/admin/v1/bundles/${b.body.id}`, { parentId: menu.body.id, kind: 'bundle', name: { en: '30 minutes', st: '' }, pricePlanCode: 'PP-CALL-30', price: 7, sort: 10, enabled: false }, admin)
    expect(off.status).toBe(200)
    expect((await buy('PP-CALL-30')).status).toBe(400)
    expect((await t.call('DELETE', `/admin/v1/bundles/${menu.body.id}`, undefined, admin)).status).toBe(409) // has a bundle in it
    expect((await t.call('DELETE', `/admin/v1/bundles/${b.body.id}`, undefined, admin)).status).toBe(204)
    expect((await t.call('DELETE', `/admin/v1/bundles/${menu.body.id}`, undefined, admin)).status).toBe(204)
  })
})
