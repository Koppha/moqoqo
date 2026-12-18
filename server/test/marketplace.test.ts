import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sweepMarket } from '../src/services/marketplace'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// Marketplace: merchants list goods, vouchers and services; buyers pay with the PIN; escrow holds the money until the
// buyer confirms (or the seller takes the pickup code, or the release date passes); direct categories pay at once;
// ETL keeps a commission; disputes are decided in the portal.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let cafe: { token: string; user: any }
const product = (body: Record<string, unknown>) => t.call('POST', '/v1/market/products', {
  categoryId: 'groceries', kind: 'physical', title: 'Maize meal 10 kg', description: 'Fresh', price: 100, stock: 5,
  pickup: true, delivery: true, deliveryFee: 20, pickupAddress: 'Kingsway, Maseru', active: true, ...body,
}, cafe.token)
const buy = (productId: string, extra: Record<string, unknown> = {}) =>
  t.call('POST', '/v1/market/orders', { productId, quantity: 1, fulfilment: 'pickup', pin: '1234', clientId: crypto.randomUUID(), ...extra }, lerato.token)
const act = (id: string, action: string, token: string, body: Record<string, unknown> = {}) => t.call('POST', `/v1/market/orders/${id}/${action}`, body, token)
const bal = async (u: { token: string }) => Math.round((await balanceOf(t, u.token)) * 100)

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  cafe = await t.login(N.cafe, 'business')
})
afterAll(() => t.close())

describe('Marketplace', () => {
  it('only merchants sell; buyers see active products by category and search', async () => {
    expect((await t.call('POST', '/v1/market/products', { categoryId: 'groceries', kind: 'physical', title: 'Nope', description: '', price: 5, stock: null, pickup: true, delivery: false, deliveryFee: 0, pickupAddress: 'x', active: true }, lerato.token)).status).toBe(403)
    const p = await product({})
    expect(p.status).toBe(201)
    expect(p.body).toMatchObject({ title: 'Maize meal 10 kg', price: 100, stock: 5, seller: { id: cafe.user.id, etlShop: false } })
    const hidden = await product({ title: 'Hidden thing', active: false })
    const home = (await t.call('GET', '/v1/market?category=groceries', undefined, lerato.token)).body
    expect(home.products.map((x: any) => x.id)).toContain(p.body.id)
    expect(home.products.map((x: any) => x.id)).not.toContain(hidden.body.id)
    expect((await t.call('GET', '/v1/market?q=maize', undefined, lerato.token)).body.products).toHaveLength(1)
    expect((await t.call('GET', '/v1/market/mine', undefined, cafe.token)).body.products).toHaveLength(2)
  })

  it('escrow pickup: money is held, the seller takes the code, then gets the payout less commission', async () => {
    const p = (await product({ title: 'Cooking oil', price: 50, stock: 2 })).body
    const [b0, s0] = [await bal(lerato), await bal(cafe)]
    const order = await buy(p.id)
    expect(order.status).toBe(201)
    expect(order.body).toMatchObject({ status: 'paid', escrow: true, total: 50, commission: 1.5, payout: 48.5, mine: 'buyer' })
    expect(order.body.pickupCode).toMatch(/^\d{6}$/)
    expect(await bal(lerato)).toBe(b0 - 5000)
    expect(await bal(cafe)).toBe(s0) // held
    const sellerView = (await t.call('GET', `/v1/market/orders/${order.body.id}`, undefined, cafe.token)).body
    expect(sellerView.pickupCode).toBeUndefined()
    expect((await t.call('GET', `/v1/market/products/${p.id}`, undefined, lerato.token)).body.stock).toBe(1)

    expect((await act(order.body.id, 'ready', cafe.token)).body.status).toBe('ready')
    expect((await act(order.body.id, 'collect', cafe.token, { code: '000000' === order.body.pickupCode ? '111111' : '000000' })).status).toBe(400)
    const done = await act(order.body.id, 'collect', cafe.token, { code: order.body.pickupCode })
    expect(done.body.status).toBe('completed')
    expect(await bal(cafe)).toBe(s0 + 4850)
  })

  it('delivery: the buyer can dispute; the portal refunds and stock comes back', async () => {
    const p = (await product({ title: 'Blanket', price: 200, stock: 1, categoryId: 'home' })).body
    const b0 = await bal(lerato)
    const o = (await buy(p.id, { fulfilment: 'delivery', address: 'Ha Thetsane' })).body
    expect(o.total).toBe(220) // with the delivery fee
    expect((await buy(p.id, { fulfilment: 'delivery', address: 'x' })).status).toBe(409) // sold out
    const sent = (await act(o.id, 'ready', cafe.token)).body
    expect(sent.status).toBe('sent')
    expect(sent.releaseAt).toBeTruthy()
    expect((await act(o.id, 'dispute', lerato.token, { reason: 'Wrong colour' })).body.status).toBe('disputed')
    const list = (await t.call('GET', '/admin/v1/market/orders?status=disputed', undefined, admin)).body
    expect(list.items.map((x: any) => x.id)).toEqual([o.id])
    expect((await t.call('GET', '/admin/v1/market-summary', undefined, admin)).body).toMatchObject({ openDisputes: 1, heldInEscrow: 220 })
    const r = await t.call('POST', `/admin/v1/market/orders/${o.id}/resolve`, { outcome: 'refund', note: 'Seller agreed' }, admin)
    expect(r.body).toMatchObject({ status: 'cancelled', resolution: 'EcoCash: Seller agreed' })
    expect(await bal(lerato)).toBe(b0)
    expect((await t.call('GET', `/v1/market/products/${p.id}`, undefined, lerato.token)).body.stock).toBe(1)
  })

  it('auto-releases sent orders after the release date', async () => {
    const p = (await product({ title: 'Sugar', price: 40, stock: null })).body
    const o = (await buy(p.id, { fulfilment: 'delivery', address: 'Maseru West' })).body
    await act(o.id, 'ready', cafe.token)
    const s0 = await bal(cafe)
    await t.server.db.query(`UPDATE market_orders SET release_at = now() - interval '1 minute' WHERE id = $1`, [o.id])
    expect(await sweepMarket(t.server.ctx)).toBe(1)
    expect((await t.call('GET', `/v1/market/orders/${o.id}`, undefined, lerato.token)).body.status).toBe('completed')
    expect(await bal(cafe)).toBe(s0 + Math.round(6000 * 0.97))
  })

  it('vouchers: paid to the seller at once, less commission; codes delivered to the buyer only', async () => {
    const v = (await product({ title: 'Cinema ticket', kind: 'digital', categoryId: 'vouchers', price: 80, stock: null, pickup: false, delivery: false })).body
    expect(v.stock).toBe(0)
    await t.call('POST', `/v1/market/products/${v.id}/codes`, { codes: ['CIN-001', 'CIN-002', 'CIN-001'] }, cafe.token)
    expect((await t.call('GET', `/v1/market/products/${v.id}`, undefined, lerato.token)).body.stock).toBe(2)
    const s0 = await bal(cafe)
    const o = (await buy(v.id, { quantity: 2, fulfilment: 'instant' })).body
    expect(o).toMatchObject({ status: 'completed', escrow: false, total: 160, vouchers: ['CIN-001', 'CIN-002'] })
    expect(await bal(cafe)).toBe(s0 + 16000 - 480) // 3% commission
    expect((await t.call('GET', `/v1/market/orders/${o.id}`, undefined, cafe.token)).body.vouchers).toBeUndefined()
    expect((await buy(v.id, { fulfilment: 'instant' })).status).toBe(409)
  })

  it('cancelling: the buyer before the seller acts, refunded in full; same clientId is not charged twice', async () => {
    const p = (await product({ title: 'Rice', price: 30, stock: null })).body
    const b0 = await bal(lerato)
    const clientId = crypto.randomUUID()
    const a = (await buy(p.id, { clientId })).body
    const again = (await buy(p.id, { clientId })).body
    expect(again.id).toBe(a.id)
    expect(await bal(lerato)).toBe(b0 - 3000)
    expect((await act(a.id, 'cancel', lerato.token)).body.status).toBe('cancelled')
    expect(await bal(lerato)).toBe(b0)
    expect((await act(a.id, 'confirm', lerato.token)).status).toBe(409)
  })

  it('delivery by distance: quote from the shop pin, server-side fee, out of range refused, drop-off shown to the seller', async () => {
    const shopAt = { lat: -29.3142, lng: 27.4833 }
    // Distance pricing needs the shop's pin, the price per km and how far they deliver.
    expect((await product({ title: 'Paraffin 5 L', deliveryPricing: 'distance', deliveryFee: 10, deliveryPerKm: 5, deliveryMaxKm: 10 })).status).toBe(400)
    const p = (await product({ title: 'Paraffin 5 L', price: 60, stock: null, deliveryPricing: 'distance', deliveryFee: 10, deliveryPerKm: 5, deliveryMaxKm: 10, shopAt })).body
    expect(p).toMatchObject({ deliveryPricing: 'distance', deliveryFee: 10, deliveryPerKm: 5, deliveryMaxKm: 10, shopAt })

    const near = { lat: -29.3142, lng: 27.5142 } // ~3 km east
    const q = (await t.call('POST', '/v1/market/delivery-quote', { productId: p.id, quantity: 2, dropoff: near }, lerato.token)).body
    expect(q.distanceKm).toBeGreaterThan(2.5)
    expect(q.distanceKm).toBeLessThan(3.5)
    expect(q).toMatchObject({ pricing: 'distance', inRange: true, maxKm: 10 })
    expect(q.fee).toBe(Math.round((10 + 5 * q.distanceKm) * 100) / 100)
    expect(q.total).toBe(Math.round((120 + q.fee) * 100) / 100)

    const far = { lat: -29.3142, lng: 27.6833 } // ~19 km
    expect((await t.call('POST', '/v1/market/delivery-quote', { productId: p.id, quantity: 1, dropoff: far }, lerato.token)).body.inRange).toBe(false)
    const b0 = await bal(lerato)
    expect((await buy(p.id, { fulfilment: 'delivery', dropoff: { ...far, name: 'Roma' } })).status).toBe(400)
    expect((await buy(p.id, { fulfilment: 'delivery', address: 'Ha Abia' })).status).toBe(400) // distance needs a pin
    expect(await bal(lerato)).toBe(b0)

    // A fee or total sent by the app is ignored: the server works it out from the drop-off.
    const o = await buy(p.id, { quantity: 2, fulfilment: 'delivery', dropoff: { ...near, name: 'Ha Thetsane' }, address: 'Blue gate', deliveryFee: 0, total: 1 })
    expect(o.status).toBe(201)
    expect(o.body).toMatchObject({ deliveryFee: q.fee, total: q.total, distanceKm: q.distanceKm, address: 'Blue gate', dropoff: { ...near, name: 'Ha Thetsane' } })
    expect(await bal(lerato)).toBe(b0 - Math.round(q.total * 100))
    const seller = (await t.call('GET', `/v1/market/orders/${o.body.id}`, undefined, cafe.token)).body
    expect(seller).toMatchObject({ dropoff: { ...near, name: 'Ha Thetsane' }, distanceKm: q.distanceKm, deliveryFee: q.fee })
  })

  it('fixed delivery fee stays the same wherever it goes; the drop-off is kept for the seller', async () => {
    const p = (await product({ title: 'Candles', price: 25, stock: null, shopAt: { lat: -29.3142, lng: 27.4833 } })).body
    expect(p.deliveryPricing).toBe('fixed')
    const q = (await t.call('POST', '/v1/market/delivery-quote', { productId: p.id, quantity: 1, dropoff: { lat: -29.3142, lng: 27.6833 } }, lerato.token)).body
    expect(q).toMatchObject({ pricing: 'fixed', fee: 20, total: 45, inRange: true })
    const o = (await buy(p.id, { fulfilment: 'delivery', dropoff: { lat: -29.3142, lng: 27.6833, name: 'Roma' } })).body
    expect(o).toMatchObject({ deliveryFee: 20, total: 45, dropoff: { name: 'Roma' } })
    expect(o.distanceKm).toBeGreaterThan(15)
  })

  it('portal: categories, commission and official shops are settings; products can be removed', async () => {
    const s = (await t.call('GET', '/admin/v1/market-settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/market-settings', { ...s, officialMerchantIds: [cafe.user.id] }, admin)
    expect(saved.status).toBe(200)
    const home = (await t.call('GET', '/v1/market', undefined, lerato.token)).body
    expect(home.products[0].seller.etlShop).toBe(true)
    const id = home.products[0].id
    await t.call('POST', `/admin/v1/market/products/${id}/status`, { status: 'removed' }, admin)
    expect((await t.call('GET', `/v1/market/products/${id}`, undefined, lerato.token)).status).toBe(404)
  })
})
