import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mockEsimSupplier } from '../src/services/esimSupplier'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let lerato: { token: string; user: any }
let palesa: { token: string; user: any }
let admin: string

beforeAll(async () => {
  t = await startTestServer()
  lerato = await t.login(N.lerato)
  palesa = await t.login(N.palesa)
  admin = await t.adminLogin()
})
afterAll(() => t.close())

const buy = (body: Record<string, unknown>, token = lerato.token) =>
  t.call('POST', '/v1/esim/orders', { pin: '1234', clientId: crypto.randomUUID(), ...body }, token)

describe('Travel eSIM catalogue', () => {
  it('lists enabled destinations with their cheapest plan; South Africa from M79.20', async () => {
    const r = await t.call('GET', '/v1/esim', undefined, lerato.token)
    expect(r.status).toBe(200)
    const za = r.body.destinations.find((d: any) => d.id === 'esd-za')
    expect(za).toMatchObject({ name: 'South Africa', countryCode: 'ZA', type: 'local', fromPrice: 79.2, planCount: 4, popular: true })
    expect(r.body.destinations.some((d: any) => d.type === 'regional')).toBe(true)
    expect(r.body.destinations.some((d: any) => d.type === 'global')).toBe(true)
    expect(r.body.support).toEqual({ whatsapp: '+26666100100', phone: '100', email: 'roaming@etl.co.ls' })
    const detail = await t.call('GET', '/v1/esim/destinations/esd-za', undefined, lerato.token)
    expect(detail.body.plans[0]).toMatchObject({ name: '1 GB · 7 days', dataMb: 1024, validityDays: 7, price: 79.2 })
  })

  it('hides disabled destinations and plans', async () => {
    const o = (await t.call('GET', '/admin/v1/esim', undefined, admin)).body
    const sz = o.destinations.find((d: any) => d.id === 'esd-sz')
    await t.call('PUT', '/admin/v1/esim/destinations/esd-sz', { ...sz, enabled: false }, admin)
    const list = (await t.call('GET', '/v1/esim', undefined, lerato.token)).body.destinations
    expect(list.some((d: any) => d.id === 'esd-sz')).toBe(false)
    expect((await t.call('GET', '/v1/esim/destinations/esd-sz', undefined, lerato.token)).status).toBe(404)
    await t.call('PUT', '/admin/v1/esim/destinations/esd-sz', { ...sz, enabled: true }, admin)
  })
})

describe('buying an eSIM', () => {
  let orderId: string

  it('pays from the wallet and returns the QR details from the supplier', async () => {
    const before = await balanceOf(t, lerato.token)
    const r = await buy({ planId: 'esp-za-1gb' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ destinationName: 'South Africa', planName: '1 GB · 7 days', amount: 79.2, status: 'ready', smdpAddress: 'smdp.mock-esim.invalid' })
    expect(r.body.reference).toMatch(/^ES\d{10}$/)
    expect(r.body.iccid).toMatch(/^8926601\d{12}$/)
    expect(r.body.lpa).toBe(`LPA:1$smdp.mock-esim.invalid$${r.body.activationCode}`)
    expect(r.body.balance).toBeCloseTo(before - 79.2, 2)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before - 79.2, 2)
    const tx = (await t.call('GET', '/v1/transactions?limit=1', undefined, lerato.token)).body[0]
    expect(tx).toMatchObject({ kind: 'service', amount: -79.2 })
    expect(tx.description).toContain('Travel eSIM · South Africa')
    orderId = r.body.id
  })

  it('the same clientId does not pay twice', async () => {
    const clientId = crypto.randomUUID()
    const a = await buy({ planId: 'esp-bw-1gb', clientId })
    const before = await balanceOf(t, lerato.token)
    const b = await buy({ planId: 'esp-bw-1gb', clientId })
    expect(b.body.id).toBe(a.body.id)
    expect(await balanceOf(t, lerato.token)).toBe(before)
  })

  it('refuses a wrong PIN, short funds and plans that are off, without taking money', async () => {
    const before = await balanceOf(t, lerato.token)
    expect((await buy({ planId: 'esp-za-1gb', pin: '9999' })).body.error.code).toBe('WRONG_PIN')
    expect(await balanceOf(t, lerato.token)).toBe(before)
    // A plan priced just above Palesa's balance (small enough for her KYC tier).
    const poor = await balanceOf(t, palesa.token)
    const made = await t.call('POST', '/admin/v1/esim/destinations/esd-ke/plans', { name: 'Short funds test', dataMb: 100, validityDays: 1, cost: poor + 1, supplierCode: 'TBC-SHORT', enabled: true }, admin)
    const pricey = made.body.destinations.find((d: any) => d.id === 'esd-ke').plans.find((p: any) => p.name === 'Short funds test')
    const short = await buy({ planId: pricey.id }, palesa.token)
    expect(short.body.error.code).toBe('INSUFFICIENT_FUNDS')
    expect(await balanceOf(t, palesa.token)).toBe(poor)
    await t.call('DELETE', `/admin/v1/esim/plans/${pricey.id}`, undefined, admin)
    const plan = (await t.call('GET', '/admin/v1/esim', undefined, admin)).body.destinations.find((d: any) => d.id === 'esd-za').plans.find((p: any) => p.id === 'esp-za-3gb')
    await t.call('PUT', '/admin/v1/esim/plans/esp-za-3gb', { ...plan, enabled: false }, admin)
    expect((await buy({ planId: 'esp-za-3gb' })).status).toBe(404)
    await t.call('PUT', '/admin/v1/esim/plans/esp-za-3gb', { ...plan, enabled: true }, admin)
    expect(await balanceOf(t, lerato.token)).toBe(before)
  })

  it('rolls the payment back when the supplier cannot issue the eSIM', async () => {
    const plan = (await t.call('GET', '/admin/v1/esim', undefined, admin)).body.destinations.find((d: any) => d.id === 'esd-na').plans[0]
    await t.call('PUT', `/admin/v1/esim/plans/${plan.id}`, { ...plan, supplierCode: 'FAIL-TEST' }, admin)
    const before = await balanceOf(t, lerato.token)
    expect((await buy({ planId: plan.id })).status).toBe(409)
    expect(await balanceOf(t, lerato.token)).toBe(before)
    await t.call('PUT', `/admin/v1/esim/plans/${plan.id}`, plan, admin)
  })

  it('my eSIMs show usage; a top-up keeps the same eSIM and adds data', async () => {
    const mine = (await t.call('GET', '/v1/esim/orders', undefined, lerato.token)).body
    const first = mine.find((o: any) => o.id === orderId)
    expect(first.usage).toMatchObject({ installed: false, usedMb: 0, remainingMb: 1024 })
    const up = await buy({ planId: 'esp-za-3gb', topUpOf: orderId })
    expect(up.status).toBe(201)
    expect(up.body).toMatchObject({ topUpOf: orderId, iccid: first.iccid, lpa: first.lpa, emailed: false })
    mockEsimSupplier.simulate(first.iccid, 500)
    const one = (await t.call('GET', `/v1/esim/orders/${orderId}`, undefined, lerato.token)).body
    expect(one).toMatchObject({ status: 'active', usage: { installed: true, usedMb: 500, remainingMb: 1024 + 3072 - 500 } })
    expect((await buy({ planId: 'esp-us-1gb', topUpOf: orderId })).status).toBe(400)
    expect((await t.call('GET', `/v1/esim/orders/${orderId}`, undefined, palesa.token)).status).toBe(404)
  })

  it('refunds: a top-up whose data is untouched, but not an installed eSIM', async () => {
    const mine = (await t.call('GET', '/v1/esim/orders', undefined, lerato.token)).body
    const topUp = mine.find((o: any) => o.topUpOf === orderId)
    expect((await t.call('POST', `/admin/v1/esim/orders/${orderId}/refund`, { reason: 'Customer asked' }, admin)).body.error.message).toMatch(/top-ups first/)
    const before = await balanceOf(t, lerato.token)
    const r = await t.call('POST', `/admin/v1/esim/orders/${topUp.id}/refund`, { reason: 'Customer asked' }, admin)
    expect(r.status).toBe(200)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before + topUp.amount, 2)
    expect((await t.call('POST', `/admin/v1/esim/orders/${topUp.id}/refund`, { reason: 'again' }, admin)).status).toBe(409)
    expect((await t.call('POST', `/admin/v1/esim/orders/${orderId}/refund`, { reason: 'Customer asked' }, admin)).body.error.message).toMatch(/installed/)
    // Not installed yet: money back.
    const fresh = await buy({ planId: 'esp-gb-1gb' })
    const r2 = await t.call('POST', `/admin/v1/esim/orders/${fresh.body.id}/refund`, { reason: 'Trip cancelled' }, admin)
    expect(r2.body.orders.find((o: any) => o.id === fresh.body.id)).toMatchObject({ status: 'refunded', refundedBy: 'admin@test.local', refundReason: 'Trip cancelled' })
    const audit = (await t.call('GET', '/admin/v1/audit?query=esim.refund', undefined, admin)).body
    expect(JSON.stringify(audit)).toContain('esim.refund')
  })
})

describe('portal', () => {
  it('creates, edits and deletes destinations and plans, with markup on the price', async () => {
    const created = await t.call('POST', '/admin/v1/esim/destinations', { name: 'Lesotho test', countryCode: 'ls', type: 'local', enabled: true }, admin)
    expect(created.status).toBe(201)
    const d = created.body.destinations.find((x: any) => x.name === 'Lesotho test')
    expect(d.countryCode).toBe('LS')
    expect((await t.call('POST', '/admin/v1/esim/destinations', { name: 'Bad', type: 'local', enabled: true }, admin)).status).toBe(400)
    const withPlan = await t.call('POST', `/admin/v1/esim/destinations/${d.id}/plans`, { name: '2 GB · 10 days', dataMb: 2048, validityDays: 10, cost: 100, supplierCode: 'TBC-LS-2GB', enabled: true }, admin)
    const plan = withPlan.body.destinations.find((x: any) => x.id === d.id).plans[0]
    expect(plan).toMatchObject({ cost: 100, price: 100, orders: 0 })

    const s = withPlan.body.settings
    const marked = await t.call('PUT', '/admin/v1/esim/settings', { ...s, markupPercent: 10 }, admin)
    expect(marked.body.markupPercent).toBe(10)
    const shown = (await t.call('GET', `/v1/esim/destinations/${d.id}`, undefined, lerato.token)).body
    expect(shown.plans[0].price).toBe(110)
    await t.call('PUT', '/admin/v1/esim/settings', { ...s, markupPercent: 0 }, admin)

    const gone = await t.call('DELETE', `/admin/v1/esim/destinations/${d.id}`, undefined, admin)
    expect(gone.body.destinations.some((x: any) => x.id === d.id)).toBe(false)
    const k = gone.body.kpis
    expect(k.orders).toBeGreaterThanOrEqual(2)
    expect(k.topDestinations[0].name).toBeTruthy()
  })

  it('live supplier mode refuses orders until a supplier is connected; customers cannot reach the portal routes', async () => {
    const s = (await t.call('GET', '/admin/v1/esim', undefined, admin)).body.settings
    await t.call('PUT', '/admin/v1/esim/settings', { ...s, supplierMode: 'live' }, admin)
    const before = await balanceOf(t, lerato.token)
    const r = await buy({ planId: 'esp-za-1gb' })
    expect(r.status).toBe(409)
    expect(await balanceOf(t, lerato.token)).toBe(before)
    await t.call('PUT', '/admin/v1/esim/settings', { ...s, supplierMode: 'mock' }, admin)
    expect((await t.call('GET', '/admin/v1/esim', undefined, lerato.token)).status).toBe(401)
  })
})
