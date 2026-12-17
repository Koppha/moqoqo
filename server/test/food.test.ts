import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_FOOD, deliveryFeeCents, withinHours } from '../src/services/food'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'
import { driverItems } from './rideDriverItems'

const HOME = { name: 'Home, Ha Abia', lat: -29.335, lng: 27.495 }
const NEAR_KITCHEN = { lat: -29.3292, lng: 27.4905 }

type Who = { token: string; user: any }
let t: TestServer
let admin: string
let lerato: Who
let mme: Who
let thabo: Who
let palesa: Who
let cafe: Who
let taxi: Who
let kitchenId = ''
let papaId = ''
let chakalakaId = ''

const call = (method: string, url: string, body: unknown, who: Who) => t.call(method, url, body, who.token)
const cart = () => [{ itemId: papaId, qty: 2, extras: [chakalakaId] }]
const order = (who: Who, pin = '1234') =>
  call('POST', '/v1/food/orders', { restaurantId: kitchenId, items: cart(), drop: HOME, note: 'Gate is blue', pin, clientId: crypto.randomUUID() }, who)

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  mme = await t.login(N.mme)
  thabo = await t.login(N.thabo)
  palesa = await t.login(N.palesa)
  cafe = await t.login(N.cafe, 'business')
  taxi = await t.login(N.taxi, 'business')

  // The demo kitchen, open all day so the tests don't depend on the clock.
  const k = (await call('GET', '/v1/food/kitchen', undefined, cafe)).body
  const r = k.restaurants.find((x: any) => x.name === 'Ha Abia Cafe Kitchen')
  kitchenId = r.id
  const papa = r.menu.flatMap((c: any) => c.items).find((i: any) => i.name === 'Papa le nama')
  papaId = papa.id
  chakalakaId = papa.extras.find((e: any) => e.name === 'Chakalaka').id
  const body = {
    name: r.name, cuisine: r.cuisine, description: r.description, address: r.address, lat: r.lat, lng: r.lng, openTime: '00:00', closeTime: '00:00',
    prepMinutes: r.prepMinutes, radiusKm: r.radiusKm, minOrder: r.minOrder, isOpen: true,
  }
  expect((await call('PUT', `/v1/food/kitchen/restaurants/${kitchenId}`, body, cafe)).status).toBe(200)

  // Two approved drivers with Deliveries on, online next to the kitchen (Thabo is the demo driver; Palesa registers).
  const reg = await call('POST', '/v1/rides/driver/register', {
    dateOfBirth: '1994-02-02', licenceNumber: 'LS-DL-77777', vehicle: { make: 'Honda', model: 'Fit', colour: 'Blue', plate: 'C 123 D', year: 2015 },
    gender: 'female', seats: 4, wantedTypes: ['express'],
    items: await driverItems(t, palesa.token, { requiredOnly: true }),
  }, palesa)
  expect(reg.status).toBe(200)
  expect((await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/decision`, { status: 'approved' }, admin)).status).toBe(200)
  for (const d of [thabo, palesa]) {
    expect((await call('POST', '/v1/rides/driver/online', { online: true, at: NEAR_KITCHEN }, d)).status).toBe(200)
  }
})
afterAll(() => t.close())

describe('pricing', () => {
  it('hours, delivery fee and the placeholders', () => {
    expect(DEFAULT_FOOD).toMatchObject({ commissionPercent: 10, deliveryBase: 15, deliveryPerKm: 4, serviceFee: 2 })
    expect(withinHours('08:00', '21:00', new Date('2026-12-16T10:00:00Z'))).toBe(true) // 12:00 Lesotho
    expect(withinHours('08:00', '21:00', new Date('2026-12-16T19:30:00Z'))).toBe(false) // 21:30
    expect(withinHours('18:00', '02:00', new Date('2026-12-16T22:30:00Z'))).toBe(true) // 00:30, past midnight
    expect(withinHours('00:00', '00:00', new Date('2026-12-16T03:00:00Z'))).toBe(true) // all day
    expect(deliveryFeeCents(DEFAULT_FOOD, 1.2)).toBe(2000) // ceil(15 + 4.8) = M20
  })

  it('quotes from the menu prices, with delivery and service fees', async () => {
    const q = (await call('POST', '/v1/food/quote', { restaurantId: kitchenId, items: cart(), drop: HOME }, lerato)).body
    expect(q.subtotal).toBe(146) // (65 + 8) × 2
    expect(q.serviceFee).toBe(2)
    expect(q.total).toBe(146 + q.deliveryFee + 2)
    expect(q.problem).toBeUndefined()
    const far = (await call('POST', '/v1/food/quote', { restaurantId: kitchenId, items: cart(), drop: { lat: -29.82, lng: 27.24 } }, lerato)).body
    expect(far.problem).toMatch(/delivers up to/)
  })

  it('lists restaurants with distance and fees', async () => {
    const h = (await call('GET', `/v1/food?lat=${HOME.lat}&lng=${HOME.lng}`, undefined, lerato)).body
    const r = h.restaurants.find((x: any) => x.id === kitchenId)
    expect(r).toMatchObject({ openNow: true, delivers: true })
    expect(r.deliveryFee).toBeGreaterThan(0)
    expect((await call('GET', '/v1/food?q=pizza', undefined, lerato)).body.restaurants.map((x: any) => x.name)).toEqual(['Pioneer Pizza Corner'])
  })
})

describe('an order', () => {
  let id = ''
  let total = 0
  let fee = 0
  let code = ''
  const before = new Map<string, number>()

  it('holds the total when the customer orders (PIN)', async () => {
    before.set('lerato', await balanceOf(t, lerato.token))
    before.set('cafe', await balanceOf(t, cafe.token))
    expect((await order(lerato, '0000')).status).toBe(403)
    const r = await order(lerato)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ as: 'customer', status: 'placed', subtotal: 146 })
    expect(r.body.code).toMatch(/^\d{4}$/)
    id = r.body.id
    total = r.body.total
    fee = r.body.deliveryFee
    code = r.body.code
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before.get('lerato')! - total, 2)
  })

  it('only the restaurant that owns it sees it, with the customer’s first name only', async () => {
    const k = (await call('GET', '/v1/food/kitchen', undefined, cafe)).body
    const o = k.active.find((x: any) => x.id === id)
    expect(o).toMatchObject({ as: 'restaurant', customerName: 'Lerato', payout: 131.4 })
    expect(o.code).toBeUndefined()
    expect(JSON.stringify(k)).not.toContain(N.lerato.slice(4))

    const other = (await call('GET', '/v1/food/kitchen', undefined, taxi)).body
    expect(other.restaurants).toEqual([])
    expect(other.active).toEqual([])
    expect((await call('GET', `/v1/food/orders/${id}`, undefined, taxi)).status).toBe(404)
    expect((await call('POST', `/v1/food/orders/${id}/accept`, {}, taxi)).status).toBe(404)
    // Customers can't run a kitchen.
    expect((await call('GET', '/v1/food/kitchen', undefined, lerato)).status).toBe(403)
  })

  it('the restaurant accepts; then the customer can’t cancel', async () => {
    const a = await call('POST', `/v1/food/orders/${id}/accept`, {}, cafe)
    expect(a.body.status).toBe('accepted')
    expect((await call('POST', `/v1/food/orders/${id}/cancel`, {}, lerato)).status).toBe(409)
  })

  it('offers it to couriers with Deliveries on, without the customer’s number; the first to take it wins', async () => {
    expect((await call('GET', '/v1/food/courier/offers', undefined, thabo)).status).toBe(403) // Deliveries off
    for (const d of [thabo, palesa]) expect((await call('POST', '/v1/food/courier/deliveries', { on: true }, d)).body.delivers).toBe(true)
    const offers = (await call('GET', '/v1/food/courier/offers', undefined, thabo)).body
    const o = offers.find((x: any) => x.id === id)
    expect(o).toMatchObject({ fee, items: 2, restaurant: { name: 'Ha Abia Cafe Kitchen' } })
    expect(JSON.stringify(offers)).not.toContain(N.lerato.slice(4))

    before.set('thabo', await balanceOf(t, thabo.token))
    before.set('palesa', await balanceOf(t, palesa.token))
    const [a, b] = await Promise.all([call('POST', `/v1/food/orders/${id}/take`, {}, thabo), call('POST', `/v1/food/orders/${id}/take`, {}, palesa)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.status === 200 ? thabo : palesa
    const key = winner === thabo ? 'thabo' : 'palesa'
    const view = (await call('GET', `/v1/food/orders/${id}`, undefined, winner)).body
    expect(view).toMatchObject({ as: 'courier', customerName: 'Lerato', payout: fee, drop: { name: HOME.name } })
    expect(view.code).toBeUndefined()
    expect(JSON.stringify(view)).not.toContain(N.lerato.slice(4))
    // The customer sees their courier.
    expect((await call('GET', `/v1/food/orders/${id}`, undefined, lerato)).body.courier.plate).toBeTruthy()

    // Pickup only when it's ready; delivery only with the customer's code.
    expect((await call('POST', `/v1/food/orders/${id}/pickup`, {}, winner)).status).toBe(409)
    expect((await call('POST', `/v1/food/orders/${id}/ready`, {}, cafe)).body.status).toBe('ready')
    expect((await call('POST', `/v1/food/orders/${id}/pickup`, {}, winner)).body.status).toBe('picked_up')
    const wrong = await call('POST', `/v1/food/orders/${id}/deliver`, { code: code === '0000' ? '1111' : '0000' }, winner)
    expect(wrong.status).toBe(400)
    const done = await call('POST', `/v1/food/orders/${id}/deliver`, { code }, winner)
    expect(done.body.status).toBe('delivered')

    // Restaurant: food less 10% commission. Courier: the delivery fee. EcoCash keeps commission + service fee.
    expect(await balanceOf(t, cafe.token)).toBeCloseTo(before.get('cafe')! + 131.4, 2)
    expect(await balanceOf(t, winner.token)).toBeCloseTo(before.get(key)! + fee, 2)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before.get('lerato')! - total, 2)
  })
})

describe('money back', () => {
  it('a rejected order is refunded in full', async () => {
    const start = await balanceOf(t, mme.token)
    const o = (await order(mme)).body
    expect(await balanceOf(t, mme.token)).toBeCloseTo(start - o.total, 2)
    const r = await call('POST', `/v1/food/orders/${o.id}/reject`, { reason: 'Out of beef' }, cafe)
    expect(r.body).toMatchObject({ status: 'rejected', cancelReason: 'Out of beef' })
    expect(await balanceOf(t, mme.token)).toBeCloseTo(start, 2)
  })

  it('the customer can cancel before the restaurant accepts', async () => {
    const start = await balanceOf(t, mme.token)
    const o = (await order(mme)).body
    expect((await call('POST', `/v1/food/orders/${o.id}/cancel`, {}, mme)).body.status).toBe('cancelled')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(start, 2)
  })

  it('an order the restaurant doesn’t accept in time expires and is refunded', async () => {
    const start = await balanceOf(t, mme.token)
    const o = (await order(mme)).body
    await t.server.db.query(`UPDATE food_orders SET accept_by = now() - interval '1 minute' WHERE id = $1`, [o.id])
    const mine = (await call('GET', '/v1/food/orders', undefined, mme)).body
    expect(mine.find((x: any) => x.id === o.id).status).toBe('expired')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(start, 2)
    expect((await call('POST', `/v1/food/orders/${o.id}/accept`, {}, cafe)).status).toBe(409)
  })
})

describe('portal', () => {
  it('approves new restaurants, edits settings and lists orders', async () => {
    const created = await call('POST', '/v1/food/kitchen/restaurants', {
      name: 'Taxi Rank Kota', cuisine: 'fast-food', description: 'Kotas and chips', address: 'Main rank, Maseru', lat: -29.31, lng: 27.48,
      openTime: '00:00', closeTime: '00:00', prepMinutes: 10, radiusKm: 5, minOrder: 0, isOpen: true,
    }, taxi)
    expect(created.status).toBe(201)
    expect(created.body.status).toBe('pending')
    expect((await call('GET', `/v1/food/restaurants/${created.body.id}`, undefined, lerato)).status).toBe(404) // not live yet
    const list = (await t.call('GET', '/admin/v1/food/restaurants?status=pending', undefined, admin)).body
    expect(list.items.map((r: any) => r.name)).toContain('Taxi Rank Kota')
    expect((await t.call('POST', `/admin/v1/food/restaurants/${created.body.id}/decision`, { status: 'approved' }, admin)).status).toBe(200)
    expect((await call('GET', `/v1/food/restaurants/${created.body.id}`, undefined, lerato)).status).toBe(200)
    // Still not the cafe's: the taxi merchant's kitchen shows only its own.
    expect((await call('GET', '/v1/food/kitchen', undefined, taxi)).body.restaurants.map((r: any) => r.name)).toEqual(['Taxi Rank Kota'])

    const s = (await t.call('GET', '/admin/v1/food/settings', undefined, admin)).body
    expect((await t.call('PUT', '/admin/v1/food/settings', { ...s, commissionPercent: 12 }, admin)).body.commissionPercent).toBe(12)
    const audit = JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)
    expect(audit).toContain('food.settings')
    expect(audit).toContain('food.restaurant.approved')
    const orders = (await t.call('GET', '/admin/v1/food/orders', undefined, admin)).body
    expect(orders.counts).toMatchObject({ delivered: 1, rejected: 1, cancelled: 1, expired: 1 })
    const sum = (await t.call('GET', '/admin/v1/food/summary', undefined, admin)).body
    expect(sum).toMatchObject({ ordersToday: 1, salesMonth: 146 })
    expect(sum.earnedMonth).toBeCloseTo(14.6 + 2, 2)
  })
})

describe('cash on delivery', () => {
  const cashOrder = (who: Who, items = cart()) =>
    call('POST', '/v1/food/orders', { restaurantId: kitchenId, items, drop: HOME, payMethod: 'cash', clientId: crypto.randomUUID() }, who)
  const db = () => t.server.ctx.db
  const owed = async (who: Who) => Number((await db().query<{ c: string }>('SELECT commission_owed_cents AS c FROM ride_drivers WHERE user_id = $1', [who.user.id]))[0].c)
  /** Accept, take (first courier free), ready, pick up and deliver with the code; returns the courier who carried it. */
  async function carry(o: any, accepted = false): Promise<Who> {
    if (!accepted) expect((await call('POST', `/v1/food/orders/${o.id}/accept`, {}, cafe)).status).toBe(200)
    let courier: Who | null = null
    for (const d of [palesa, thabo]) {
      if ((await call('POST', `/v1/food/orders/${o.id}/take`, {}, d)).status === 200) { courier = d; break }
    }
    expect(courier).not.toBeNull()
    expect((await call('POST', `/v1/food/orders/${o.id}/ready`, {}, cafe)).status).toBe(200)
    expect((await call('POST', `/v1/food/orders/${o.id}/pickup`, {}, courier!)).status).toBe(200)
    expect((await call('POST', `/v1/food/orders/${o.id}/deliver`, { code: o.code }, courier!)).body.status).toBe('delivered')
    return courier!
  }

  it('holds nothing; the courier collects the total, keeps the fee and pays food + service fee from their wallet', async () => {
    await db().query(`UPDATE ride_drivers SET commission_owed_cents = 0`)
    await db().query(`UPDATE users SET balance_cents = 100_000 WHERE id = ANY($1)`, [[thabo.user.id, palesa.user.id]])
    const start = new Map([[lerato.user.id, await balanceOf(t, lerato.token)], [cafe.user.id, await balanceOf(t, cafe.token)],
      [thabo.user.id, await balanceOf(t, thabo.token)], [palesa.user.id, await balanceOf(t, palesa.token)]])
    const r = await cashOrder(lerato) // no PIN needed
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ payMethod: 'cash', status: 'placed', subtotal: 146 })
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(start.get(lerato.user.id)!, 2)
    expect((await call('POST', `/v1/food/orders/${r.body.id}/accept`, {}, cafe)).status).toBe(200)
    const o = (await call('GET', '/v1/food/courier/offers', undefined, palesa)).body.find((x: any) => x.id === r.body.id)
    expect(o).toMatchObject({ payMethod: 'cash', cashToCollect: r.body.total })
    const courier = await carry(r.body, true)

    // Restaurant: food less 12% commission (the portal test set 12%), from EcoCash. Courier: −(food + service fee).
    expect(await balanceOf(t, cafe.token)).toBeCloseTo(start.get(cafe.user.id)! + 146 * 0.88, 2)
    expect(await balanceOf(t, courier.token)).toBeCloseTo(start.get(courier.user.id)! - (146 + 2), 2)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(start.get(lerato.user.id)!, 2)
    expect(await owed(courier)).toBe(0)
    const view = (await call('GET', `/v1/food/orders/${r.body.id}`, undefined, courier)).body
    expect(view).toMatchObject({ payMethod: 'cash', cashToCollect: r.body.total })
  })

  it('a courier short of money owes it (same balance as Rides); over the limit they can’t go online or take deliveries', async () => {
    await db().query(`UPDATE ride_drivers SET commission_owed_cents = 0`)
    const o = (await cashOrder(mme)).body
    // Whoever carries it has an empty wallet.
    await db().query(`UPDATE users SET balance_cents = 0 WHERE id = ANY($1)`, [[thabo.user.id, palesa.user.id]])
    const courier = await carry(o)
    expect(await owed(courier)).toBe(14_800)
    expect((await t.server.ctx.db.query<{ cash_debit: string }>('SELECT cash_debit FROM food_orders WHERE id = $1', [o.id]))[0].cash_debit).toBe('owed')
    expect((await call('GET', '/v1/food/courier', undefined, courier)).body).toMatchObject({ cashOwed: 148, debtLimit: 200 })

    // Push them over the M200 limit: no going online (rides or deliveries), no taking orders.
    await db().query(`UPDATE ride_drivers SET commission_owed_cents = 25_000 WHERE user_id = $1`, [courier.user.id])
    const on = await call('POST', '/v1/rides/driver/online', { online: true, at: NEAR_KITCHEN }, courier)
    expect(on.status).toBe(403)
    expect(on.body.error.message).toMatch(/owe EcoCash/)
    const next = (await cashOrder(lerato)).body
    expect((await call('POST', `/v1/food/orders/${next.id}/accept`, {}, cafe)).status).toBe(200)
    expect((await call('GET', '/v1/food/courier/offers', undefined, courier)).body).toEqual([])
    expect((await call('POST', `/v1/food/orders/${next.id}/take`, {}, courier)).status).toBe(403)
    // Paying it off (PIN) lets them back online.
    await db().query(`UPDATE users SET balance_cents = 100_000 WHERE id = $1`, [courier.user.id])
    expect((await call('POST', '/v1/rides/driver/settle', { pin: '1234' }, courier)).body.commissionOwed).toBe(0)
    expect(await balanceOf(t, courier.token)).toBeCloseTo(750, 2)
    expect((await call('POST', '/v1/rides/driver/online', { online: true, at: NEAR_KITCHEN }, courier)).status).toBe(200)
    await call('POST', `/v1/food/orders/${next.id}/cancel`, { reason: 'Test over' }, cafe)
  })

  it('a rejected cash order has nothing to refund', async () => {
    const start = await balanceOf(t, mme.token)
    const o = (await cashOrder(mme)).body
    const r = await call('POST', `/v1/food/orders/${o.id}/reject`, { reason: 'Closing early' }, cafe)
    expect(r.body.status).toBe('rejected')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(start, 2)
  })

  it('portal limits: max cash order value, new customers per day, and the switch', async () => {
    const s = (await t.call('GET', '/admin/v1/food/settings', undefined, admin)).body
    expect(s).toMatchObject({ cashEnabled: true, maxCashOrder: 500, newCustomerCashPerDay: 3 })
    const big = await cashOrder(lerato, [{ itemId: papaId, qty: 8, extras: [] }]) // 8 × M65 = M520 + fees
    expect(big.status).toBe(400)
    expect(big.body.error.message).toMatch(/up to M500\.00/)

    // Palesa has never had an order delivered: 3 cash orders a day.
    for (let i = 0; i < 3; i++) {
      const o = await cashOrder(palesa)
      expect(o.status).toBe(201)
      await call('POST', `/v1/food/orders/${o.body.id}/cancel`, {}, palesa)
    }
    const fourth = await cashOrder(palesa)
    expect(fourth.status).toBe(400)
    expect(fourth.body.error.message).toMatch(/3 cash orders a day/)
    // Lerato has had orders delivered: no daily limit.
    const ok = await cashOrder(lerato)
    expect(ok.status).toBe(201)
    await call('POST', `/v1/food/orders/${ok.body.id}/cancel`, {}, lerato)

    expect((await t.call('PUT', '/admin/v1/food/settings', { ...s, cashEnabled: false }, admin)).body.cashEnabled).toBe(false)
    expect((await cashOrder(lerato)).body.error.message).toMatch(/Cash on delivery isn’t available/)
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('cash on delivery off')
    await t.call('PUT', '/admin/v1/food/settings', s, admin)
  })
})
