import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_RIDES, ageOn, busyMultiplier, isNight, minFareAt, upfrontPrice } from '../src/services/rides'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'
import { driverItems } from './rideDriverItems'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const HA_ABIA = { name: 'Ha Abia', lat: -29.329, lng: 27.49 }
const MALL = { name: 'Maseru Mall', lat: -29.3297, lng: 27.5063 }
const PIONEER = { name: 'Pioneer Mall', lat: -29.3166, lng: 27.4841 }
const NEAR = { lat: -29.3292, lng: 27.4905 }

type Who = { token: string; user: any }
let t: TestServer
let admin: string
let lerato: Who
let thabo: Who
let palesa: Who
let mme: Who

const call = (method: string, url: string, body: unknown, who: Who) => t.call(method, url, body, who.token)
const db = () => t.server.ctx.db
const upload = async (who: Who) => (await call('POST', '/v1/ecosure/uploads', { fileName: 'doc.png', contentType: 'image/png', base64: PNG }, who)).body.id
const online = (who: Who) => call('POST', '/v1/rides/driver/online', { online: true, at: NEAR }, who)
const book = (who: Who, extra: Record<string, unknown> = {}) =>
  call('POST', '/v1/rides', { pickup: HA_ABIA, drop: MALL, rideType: 'express', pricing: 'fixed', payMethod: 'wallet_auto', pin: '1234', clientId: crypto.randomUUID(), ...extra }, who)
const setBalance = (who: Who, maloti: number) => db().query('UPDATE users SET balance_cents = $2 WHERE id = $1', [who.user.id, Math.round(maloti * 100)])

/** The driver EcoCash is asking about a fixed-price ride right now (has it in their offers with a countdown). */
async function askedDriver(rideId: string): Promise<{ asked: Who; other: Who }> {
  for (const [a, b] of [[thabo, palesa], [palesa, thabo]] as const) {
    const offers = (await call('GET', '/v1/rides/driver/offers', undefined, a)).body
    const o = Array.isArray(offers) ? offers.find((x: any) => x.id === rideId) : undefined
    if (o?.acceptBy) return { asked: a, other: b }
  }
  throw new Error('nobody is being asked')
}
async function accept(rideId: string): Promise<Who> {
  const { asked } = await askedDriver(rideId)
  expect((await call('POST', `/v1/rides/${rideId}/accept`, {}, asked)).status).toBe(200)
  return asked
}
async function drive(rideId: string, driver: Who, passenger: Who) {
  expect((await call('POST', `/v1/rides/${rideId}/arrived`, {}, driver)).body.status).toBe('arrived')
  const code = (await call('GET', `/v1/rides/${rideId}`, undefined, passenger)).body.code
  expect((await call('POST', `/v1/rides/${rideId}/start`, { code }, driver)).body.status).toBe('in_trip')
  return (await call('POST', `/v1/rides/${rideId}/complete`, {}, driver)).body
}

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
  palesa = await t.login(N.palesa)
  mme = await t.login(N.mme)
  const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
  expect(s).toMatchObject({ dayMinFare: 18, nightMinFare: 50, commissionPercent: 5, radiusKm: 5, acceptSeconds: 15, driverDebtLimit: 200 })
  expect(s.types.map((x: any) => x.id)).toEqual(['express', 'comfort', 'xl', 'women'])
  // Prices that don't depend on the clock: same minimum day and night, busy times off (each is tested on its own).
  expect((await t.call('PUT', '/admin/v1/rides/settings', { ...s, nightMinFare: 18, busyEnabled: false }, admin)).status).toBe(200)
  for (const w of [lerato, mme]) await setBalance(w, 2000)
})
afterAll(() => t.close())

describe('prices', () => {
  it('minimum fare by day and night (Lesotho time)', () => {
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T10:00:00Z'))).toBe(18) // 12:00
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T19:00:00Z'))).toBe(50) // 21:00
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T04:00:00Z'))).toBe(18) // 06:00
    expect(isNight({ nightStartHour: 1, nightEndHour: 4 }, new Date('2026-12-16T00:30:00Z'))).toBe(true)
  })

  it('busy times raise the upfront price, capped; a rule past midnight belongs to the day it started', () => {
    expect(busyMultiplier(DEFAULT_RIDES, new Date('2026-12-16T05:30:00Z'))).toBe(1.2) // Wednesday 07:30
    expect(busyMultiplier(DEFAULT_RIDES, new Date('2026-12-16T10:00:00Z'))).toBe(1) // Wednesday 12:00
    expect(busyMultiplier(DEFAULT_RIDES, new Date('2026-12-18T23:30:00Z'))).toBe(1.3) // Saturday 01:30: Friday night
    expect(busyMultiplier(DEFAULT_RIDES, new Date('2026-12-20T23:30:00Z'))).toBe(1) // Monday 01:30: Sunday isn't busy
    const capped = { ...DEFAULT_RIDES, busyMaxMultiplier: 1.1 }
    expect(busyMultiplier(capped, new Date('2026-12-16T05:30:00Z'))).toBe(1.1)
    const express = DEFAULT_RIDES.types[0]
    // ceil(10 + 6×10 + 0.5×24) = 82 at noon; × 1.2 = 98.4 → 99 in the morning rush.
    expect(upfrontPrice(DEFAULT_RIDES, express, 10, 24, new Date('2026-12-16T10:00:00Z'))).toEqual({ cents: 8200, surge: 1 })
    expect(upfrontPrice(DEFAULT_RIDES, express, 10, 24, new Date('2026-12-16T05:30:00Z'))).toEqual({ cents: 9900, surge: 1.2 })
    // Never below the type's minimum or the night minimum.
    expect(upfrontPrice(DEFAULT_RIDES, express, 0.5, 1, new Date('2026-12-16T10:00:00Z')).cents).toBe(1800)
    expect(upfrontPrice(DEFAULT_RIDES, express, 0.5, 1, new Date('2026-12-16T20:00:00Z')).cents).toBe(5000)
  })

  it('quotes every ride type with price, ETA and nearby drivers', async () => {
    await online(thabo)
    const q = (await call('POST', '/v1/rides/quote', { pickup: HA_ABIA, drop: MALL }, lerato)).body
    expect(q.distanceKm).toBeGreaterThan(1)
    expect(q.options.map((o: any) => o.id)).toEqual(['express', 'comfort', 'xl', 'women'])
    const [express, comfort, xl, women] = q.options
    expect(express.price).toBeGreaterThanOrEqual(18)
    expect(comfort.price).toBeGreaterThan(express.price)
    expect(express).toMatchObject({ drivers: 1, etaMinutes: expect.any(Number) })
    expect(xl).toMatchObject({ drivers: 0, etaMinutes: null }) // Thabo's Corolla isn't XL
    expect(women.drivers).toBe(0)
    expect(q.drivers.length).toBe(1)
    const withStop = (await call('POST', '/v1/rides/quote', { pickup: HA_ABIA, drop: MALL, stops: [PIONEER] }, lerato)).body
    expect(withStop.stopsFee).toBe(5)
    expect(withStop.distanceKm).toBeGreaterThan(q.distanceKm)
  })
})

describe('drivers', () => {
  it('21+, gender for Women drivers, approved for ride types by EcoCash', async () => {
    const body = (dob: string, extra: Record<string, unknown> = {}) => ({
      dateOfBirth: dob, licenceNumber: 'LS-DL-55555', vehicle: { make: 'Honda', model: 'Fit', colour: 'Blue', plate: 'b 777 c', year: 2015 },
      gender: 'female', seats: 4, wantedTypes: ['express', 'women'], ...extra,
    })
    const files = async () => ({ items: await driverItems(t, palesa.token, { types: ['express', 'women'], requiredOnly: true }) })
    const young = await call('POST', '/v1/rides/driver/register', { ...body('2010-01-01'), ...(await files()) }, palesa)
    expect(young.body.error.message).toMatch(/21/)
    const male = await call('POST', '/v1/rides/driver/register', { ...body('1995-05-20', { gender: 'male' }), ...(await files()) }, palesa)
    expect(male.body.error.message).toMatch(/women drivers only/)
    const ok = await call('POST', '/v1/rides/driver/register', { ...body('1995-05-20'), ...(await files()) }, palesa)
    expect(ok.body).toMatchObject({ status: 'pending', vehicle: { plate: 'B 777 C' }, gender: 'female', wantedTypes: ['express', 'women'], types: [] })
    expect((await online(palesa)).status).toBe(403)

    const list = (await t.call('GET', '/admin/v1/rides/drivers?status=pending', undefined, admin)).body
    expect(list.items.find((x: any) => x.userId === palesa.user.id)).toMatchObject({ age: ageOn('1995-05-20'), hasLicencePhoto: true })
    // XL needs 6 seats: refused.
    const xl = await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/decision`, { status: 'approved', types: ['xl'] }, admin)
    expect(xl.status).toBe(400)
    const approved = await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/decision`, { status: 'approved' }, admin)
    expect(approved.body).toMatchObject({ status: 'approved', types: ['express', 'women'] })
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('types express, women')
    expect((await online(palesa)).body).toMatchObject({ online: true })
  })
})

describe('a fixed-price trip, wallet taken at the end', () => {
  let rideId = ''
  let total = 0
  const before = new Map<string, number>()

  it('books with the PIN as consent and takes nothing yet', async () => {
    before.set('lerato', await balanceOf(t, lerato.token))
    expect((await book(lerato, { pin: '0000' })).status).toBe(403)
    const q = (await call('POST', '/v1/rides/quote', { pickup: HA_ABIA, drop: MALL }, lerato)).body
    const r = await book(lerato)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'requested', rideType: 'express', pricing: 'fixed', payMethod: 'wallet_auto', fare: q.options[0].price })
    expect(r.body.code).toMatch(/^\d{4}$/)
    expect(r.body.sharePath).toMatch(/^\/r\/[a-z0-9]+$/)
    rideId = r.body.id
    total = r.body.total
    expect(await balanceOf(t, lerato.token)).toBe(before.get('lerato'))
    expect((await book(lerato)).status).toBe(409) // one at a time
  })

  it('asks one driver at a time with a countdown; saying no moves it to the next', async () => {
    const { asked, other } = await askedDriver(rideId)
    const o = (await call('GET', '/v1/rides/driver/offers', undefined, asked)).body.find((x: any) => x.id === rideId)
    expect(o).toMatchObject({ pricing: 'fixed', passenger: { name: 'Lerato' } })
    expect(new Date(o.acceptBy).getTime() - Date.now()).toBeLessThanOrEqual(15_000)
    expect(JSON.stringify(o)).not.toContain(N.lerato.slice(4))
    expect((await call('GET', '/v1/rides/driver/offers', undefined, other)).body.some((x: any) => x.id === rideId)).toBe(false)
    expect((await call('POST', `/v1/rides/${rideId}/accept`, {}, other)).body.error.message).toMatch(/Too late/)
    await call('POST', `/v1/rides/${rideId}/decline`, {}, asked)
    expect((await askedDriver(rideId)).asked.user.id).toBe(other.user.id)
  })

  it('when the countdown runs out it goes to the next driver', async () => {
    const { asked } = await askedDriver(rideId)
    // Both have now been asked once; clear the declines so the timeout goes back to the first.
    await db().query('DELETE FROM ride_declines WHERE ride_id = $1', [rideId])
    await db().query(`UPDATE rides SET offered_at = now() - interval '20 seconds' WHERE id = $1`, [rideId])
    await call('GET', `/v1/rides/${rideId}`, undefined, lerato) // runs the sweep
    expect((await askedDriver(rideId)).asked.user.id).not.toBe(asked.user.id)
  })

  it('driver card, masked messages and a share link with no numbers', async () => {
    const driver = await accept(rideId)
    ;(globalThis as any).driver = driver
    const view = (await call('GET', `/v1/rides/${rideId}`, undefined, lerato)).body
    expect(view.driver).toMatchObject({ vehicle: { plate: expect.any(String) }, etaMinutes: expect.any(Number) })
    expect(view.cancelCostNow).toBe(0) // free within the grace minutes
    expect((await call('POST', `/v1/rides/${rideId}/messages`, { text: 'I’m at the blue gate' }, lerato)).status).toBe(200)
    const msgs = (await call('GET', `/v1/rides/${rideId}/messages`, undefined, driver)).body
    expect(msgs).toMatchObject([{ mine: false, text: 'I’m at the blue gate' }])
    expect(JSON.stringify(msgs)).not.toContain(N.lerato.slice(4))
    const token = view.sharePath.split('/').pop()
    const share = await t.server.app.inject({ method: 'GET', url: `/v1/rides/share/${token}` })
    expect(share.statusCode).toBe(200)
    expect(share.json()).toMatchObject({ status: 'accepted', driver: { vehicle: { plate: expect.any(String) } } })
    expect(share.body).not.toContain(N.lerato.slice(4))
    const page = await t.server.app.inject({ method: 'GET', url: `/r/${token}` })
    expect(page.headers['content-type']).toMatch(/text\/html/)
    expect(page.body).toContain('Driver on the way')
  })

  it('ending the trip takes the total from the wallet and pays the driver less 5%', async () => {
    const driver = (globalThis as any).driver as Who
    before.set('driver', await balanceOf(t, driver.token))
    const done = await drive(rideId, driver, lerato)
    const commission = Math.round(total * 5) / 100
    expect(done).toMatchObject({ status: 'completed', paymentStatus: 'paid', total, commission })
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before.get('lerato')! - total, 2)
    expect(await balanceOf(t, driver.token)).toBeCloseTo(before.get('driver')! + total - commission, 2)
  })

  it('tip goes 100% to the driver; rating and reports', async () => {
    const driver = (globalThis as any).driver as Who
    const d0 = await balanceOf(t, driver.token)
    expect((await call('POST', `/v1/rides/${rideId}/tip`, { amount: 500, pin: '1234' }, lerato)).status).toBe(400) // over the M100 max
    const tipped = await call('POST', `/v1/rides/${rideId}/tip`, { amount: 10, pin: '1234' }, lerato)
    expect(tipped.body).toMatchObject({ tip: 10, canTip: false })
    expect(await balanceOf(t, driver.token)).toBeCloseTo(d0 + 10, 2)
    expect((await call('POST', `/v1/rides/${rideId}/rate`, { stars: 5 }, lerato)).body.myStars).toBe(5)
    expect((await call('POST', `/v1/rides/${rideId}/report`, { reason: 'lost_item', detail: 'Umbrella' }, lerato)).body).toEqual({ ok: true })
    const earnings = (await call('GET', '/v1/rides/driver', undefined, driver)).body.earnings
    expect(earnings.tipsWeek).toBe(10)
    expect(earnings.tripsToday).toBe(1)
  })
})

describe('PIN at the end, and short of money', () => {
  it('the passenger confirms with the PIN after the trip (extra stop charged)', async () => {
    const r = (await book(mme, { payMethod: 'wallet_pin', pin: undefined, stops: [PIONEER] })).body
    expect(r).toMatchObject({ stopsFee: 5, total: r.fare + 5, payMethod: 'wallet_pin' })
    const driver = await accept(r.id)
    const m0 = await balanceOf(t, mme.token)
    const done = await drive(r.id, driver, mme)
    expect(done.paymentStatus).toBe('awaiting_pin')
    expect((await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body.payDueAt).toBeTruthy()
    expect((await call('POST', `/v1/rides/${r.id}/pay`, { pin: '0000' }, mme)).status).toBe(403)
    expect((await call('POST', `/v1/rides/${r.id}/pay`, { pin: '1234' }, mme)).body.paymentStatus).toBe('paid')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(m0 - r.total, 2)
  })

  it('no PIN in time: the driver is paid anyway, the passenger owes it and can’t book until it’s paid', async () => {
    const r = (await book(mme, { payMethod: 'wallet_pin', pin: undefined })).body
    const driver = await accept(r.id)
    const d0 = await balanceOf(t, driver.token)
    await drive(r.id, driver, mme)
    await db().query(`UPDATE rides SET pay_due_at = now() - interval '1 second' WHERE id = $1`, [r.id])
    const home = (await call('GET', '/v1/rides', undefined, mme)).body
    expect(home.debts).toMatchObject([{ rideReference: r.reference, amount: r.total }])
    expect(await balanceOf(t, driver.token)).toBeCloseTo(d0 + r.total - Math.round(r.total * 5) / 100, 2)
    const blocked = await book(mme)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.message).toMatch(/you owe/)
    expect((await call('POST', `/v1/rides/debts/${home.debts[0].id}/pay`, { pin: '1234' }, mme)).body).toEqual({ ok: true })
    expect((await call('GET', '/v1/rides', undefined, mme)).body.debts).toEqual([])
  })

  it('wallet short when the trip ends (automatic): owed, driver still paid', async () => {
    const r = (await book(lerato)).body
    const driver = await accept(r.id)
    const d0 = await balanceOf(t, driver.token)
    await setBalance(lerato, 1)
    const done = await drive(r.id, driver, lerato)
    expect(done.paymentStatus).toBe('debt')
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(1, 2)
    expect(await balanceOf(t, driver.token)).toBeCloseTo(d0 + r.total - Math.round(r.total * 5) / 100, 2)
    // Not enough to book either; and the debt is listed for the portal.
    const debts = (await t.call('GET', '/admin/v1/rides/debts?status=open', undefined, admin)).body
    const mine = debts.find((d: any) => d.rideReference === r.reference)
    expect(mine).toMatchObject({ amount: r.total, msisdn: N.lerato })
    expect((await t.call('POST', `/admin/v1/rides/debts/${mine.id}/waive`, { note: 'Goodwill, first time' }, admin)).body).toEqual({ ok: true })
    await setBalance(lerato, 2000)
    const again = await book(lerato)
    expect(again.status).toBe(201)
    await call('POST', `/v1/rides/${again.body.id}/cancel`, {}, lerato)
  })
})

describe('cash to the driver', () => {
  it('waiting beyond the free minutes is added; commission comes from the driver’s wallet, or is owed', async () => {
    await db().query('UPDATE ride_drivers SET commission_owed_cents = 0')
    const r = (await book(mme, { payMethod: 'cash', pin: undefined })).body
    const driver = await accept(r.id)
    expect((await call('POST', `/v1/rides/${r.id}/arrived`, {}, driver)).status).toBe(200)
    await db().query(`UPDATE rides SET arrived_at = now() - interval '8 minutes 10 seconds' WHERE id = $1`, [r.id])
    const code = (await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body.code
    await call('POST', `/v1/rides/${r.id}/start`, { code }, driver)
    await setBalance(driver, 0)
    const m0 = await balanceOf(t, mme.token)
    const done = (await call('POST', `/v1/rides/${r.id}/complete`, {}, driver)).body
    expect(done).toMatchObject({ paymentStatus: 'cash', waiting: 3, total: r.fare + 3 })
    expect(await balanceOf(t, mme.token)).toBe(m0) // paid the driver in cash
    const commission = Math.round((r.fare + 3) * 5)
    const home = (await call('GET', '/v1/rides/driver', undefined, driver)).body
    expect(home.driver.commissionOwed).toBeCloseTo(commission / 100, 2)
    expect(home.canGoOnline).toBe(true)

    // Over the limit: can't go online for rides (or deliveries) until it's paid.
    await db().query('UPDATE ride_drivers SET commission_owed_cents = 20_100 WHERE user_id = $1', [driver.user.id])
    expect((await online(driver)).status).toBe(403)
    expect((await call('GET', '/v1/rides/driver', undefined, driver)).body.canGoOnline).toBe(false)
    await setBalance(driver, 500)
    expect((await call('POST', '/v1/rides/driver/settle', { pin: '1234' }, driver)).body.commissionOwed).toBe(0)
    expect(await balanceOf(t, driver.token)).toBeCloseTo(299, 2)
    expect((await online(driver)).status).toBe(200)
  })
})

describe('cancelling, offers, women drivers, safety', () => {
  it('free within the grace minutes, then a fee paid to the driver', async () => {
    const r = (await book(mme)).body
    const driver = await accept(r.id)
    await db().query(`UPDATE rides SET accepted_at = now() - interval '3 minutes' WHERE id = $1`, [r.id])
    expect((await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body.cancelCostNow).toBe(10)
    const d0 = await balanceOf(t, driver.token)
    const m0 = await balanceOf(t, mme.token)
    const c = (await call('POST', `/v1/rides/${r.id}/cancel`, { reason: 'Too slow' }, mme)).body
    expect(c).toMatchObject({ status: 'cancelled', cancelFee: 10 })
    expect(await balanceOf(t, mme.token)).toBeCloseTo(m0 - 10, 2)
    expect(await balanceOf(t, driver.token)).toBeCloseTo(d0 + 10, 2)
  })

  it('offer your fare: not below the minimum, shown to every suitable driver, first to accept wins', async () => {
    const low = await book(lerato, { pricing: 'offer', fare: 10 })
    expect(low.body.error.message).toMatch(/minimum fare .* M18\.00/)
    const r = (await book(lerato, { pricing: 'offer', fare: 60 })).body
    expect(r).toMatchObject({ pricing: 'offer', fare: 60 })
    for (const d of [thabo, palesa]) {
      expect((await call('GET', '/v1/rides/driver/offers', undefined, d)).body.find((x: any) => x.id === r.id)).toMatchObject({ fare: 60, payout: 57 })
    }
    const raised = await call('POST', `/v1/rides/${r.id}/fare`, { fare: 70, pin: '1234' }, lerato)
    expect(raised.body.fare).toBe(70)
    const [a, b] = await Promise.all([call('POST', `/v1/rides/${r.id}/accept`, {}, thabo), call('POST', `/v1/rides/${r.id}/accept`, {}, palesa)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    await call('POST', `/v1/rides/${r.id}/cancel`, {}, lerato)
  })

  it('Women drivers go only to women drivers', async () => {
    const r = (await book(mme, { rideType: 'women' })).body
    expect((await askedDriver(r.id)).asked.user.id).toBe(palesa.user.id)
    expect((await call('POST', `/v1/rides/${r.id}/accept`, {}, thabo)).status).toBe(403)
    await call('POST', `/v1/rides/${r.id}/cancel`, {}, mme)
  })

  it('a request nobody takes expires; nothing was paid', async () => {
    const m0 = await balanceOf(t, mme.token)
    const r = (await book(mme)).body
    await db().query(`UPDATE rides SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.id])
    expect((await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body.status).toBe('expired')
    expect(await balanceOf(t, mme.token)).toBe(m0)
  })

  it('scheduled rides go out ahead of time', async () => {
    const at = new Date(Date.now() + 60 * 60_000).toISOString()
    expect((await book(mme, { scheduledFor: new Date(Date.now() + 5 * 60_000).toISOString() })).status).toBe(400) // too soon
    const r = (await book(mme, { scheduledFor: at, riderName: 'Nkhono' })).body
    expect(r).toMatchObject({ status: 'scheduled', riderName: 'Nkhono', scheduledFor: at })
    expect((await call('GET', '/v1/rides', undefined, mme)).body.upcoming.map((x: any) => x.id)).toContain(r.id)
    await db().query(`UPDATE rides SET scheduled_for = now() + interval '5 minutes' WHERE id = $1`, [r.id])
    expect((await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body.status).toBe('requested')
    await call('POST', `/v1/rides/${r.id}/cancel`, {}, mme)
  })

  it('saved places, trusted contact and SOS reach the portal', async () => {
    expect((await call('PUT', '/v1/rides/places/home', HA_ABIA, lerato)).body).toEqual({ ok: true })
    expect((await call('PUT', '/v1/rides/contact', { name: 'Mme', msisdn: N.mme }, lerato)).body).toEqual({ ok: true })
    const home = (await call('GET', '/v1/rides', undefined, lerato)).body
    expect(home.saved.home).toMatchObject({ name: 'Ha Abia' })
    expect(home.trustedContact).toMatchObject({ name: 'Mme', msisdn: N.mme })
    expect(home.recentPlaces.map((p: any) => p.name)).toContain('Maseru Mall')

    const r = (await book(lerato)).body
    const driver = await accept(r.id)
    const s = await call('POST', `/v1/rides/${r.id}/sos`, { at: NEAR }, lerato)
    expect(s.body).toEqual({ ok: true, contactTold: true })
    const alerts = (await t.call('GET', '/admin/v1/rides/alerts?status=open', undefined, admin)).body
    const a = alerts.find((x: any) => x.rideId === r.id)
    expect(a).toMatchObject({ kind: 'sos', role: 'passenger', passengerMsisdn: N.lerato, position: NEAR })
    expect((await t.call('POST', `/admin/v1/rides/alerts/${a.id}/close`, { resolution: 'Called the passenger: fine' }, admin)).body).toEqual({ ok: true })

    // Trip watch: far off the route raises an alert once.
    const code = (await call('GET', `/v1/rides/${r.id}`, undefined, lerato)).body.code
    await call('POST', `/v1/rides/${r.id}/arrived`, {}, driver)
    await call('POST', `/v1/rides/${r.id}/start`, { code }, driver)
    await call('POST', '/v1/rides/driver/location', { lat: -29.45, lng: 27.6 }, driver)
    const watch = (await t.call('GET', '/admin/v1/rides/alerts?status=open', undefined, admin)).body
    expect(watch.some((x: any) => x.rideId === r.id && x.kind === 'deviation')).toBe(true)
    await call('POST', '/v1/rides/driver/location', NEAR, driver)
    await call('POST', `/v1/rides/${r.id}/complete`, {}, driver)
  })
})

describe('portal', () => {
  it('summary, live trips, refunds and settings (audited)', async () => {
    const s = (await t.call('GET', '/admin/v1/rides/summary', undefined, admin)).body
    expect(s.tripsToday).toBeGreaterThanOrEqual(4)
    expect(s.topRoutes[0]).toMatchObject({ from: 'Ha Abia', to: 'Maseru Mall' })
    expect((await t.call('GET', '/admin/v1/rides/trips?status=live', undefined, admin)).status).toBe(200)
    const trips = (await t.call('GET', '/admin/v1/rides/trips?status=completed', undefined, admin)).body
    const paid = trips.items.find((x: any) => x.paymentStatus === 'paid')
    expect(paid).toMatchObject({ status: 'completed', rideType: expect.any(String) })
    const refund = await t.call('POST', `/admin/v1/rides/trips/${paid.id}/refund`, { amount: 5, reason: 'Long route' }, admin)
    expect(refund.body).toEqual({ ok: true })
    expect((await t.call('POST', `/admin/v1/rides/trips/${paid.id}/refund`, { amount: 10_000, reason: 'Too much' }, admin)).status).toBe(400)

    const settings = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
    const types = settings.types.map((x: any) => (x.id === 'express' ? { ...x, base: 12 } : x))
    const saved = await t.call('PUT', '/admin/v1/rides/settings', { ...settings, types, commissionPercent: 10, cancelFee: 15 }, admin)
    expect(saved.body).toMatchObject({ commissionPercent: 10, cancelFee: 15 })
    expect(saved.body.types[0].base).toBe(12)
    expect((await t.call('PUT', '/admin/v1/rides/settings', { ...settings, nightMinFare: 5 }, admin)).status).toBe(400)
    expect((await t.call('PUT', '/admin/v1/rides/settings', { ...settings, busyRules: [{ ...settings.busyRules[0], multiplier: 3 }] }, admin)).status).toBe(400) // over the cap
    const audit = JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)
    for (const a of ['rides.settings', 'rides.trip.refund', 'rides.alert.close', 'rides.debt.waive']) expect(audit).toContain(a)
  })
})

describe('driver items (portal-configured)', () => {
  const settings = async () => (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
  const save = async (patch: Record<string, unknown>) => {
    const r = await t.call('PUT', '/admin/v1/rides/settings', { ...(await settings()), ...patch }, admin)
    expect(r.status).toBe(200)
    return r.body
  }
  const needed = async (who: Who) => (await call('GET', '/v1/rides/driver', undefined, who)).body.needed as any[]

  it('a newly required item: a grace period, then no going online until it’s given', async () => {
    const s = await settings()
    const prdp = { key: 'prdp', label: { en: 'Professional driving permit (PrDP)', st: 'PrDP' }, type: 'document', required: true, types: [], expires: true }
    const saved = await save({ driverItems: [...s.driverItems, prdp], newItemGraceDays: 7 })
    expect(saved.driverItems.find((d: any) => d.key === 'prdp').requiredSince).toBeTruthy()
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('prdp*')
    // Within the grace period: asked for, still allowed online.
    const n = await needed(thabo)
    expect(n.find((x) => x.key === 'prdp')).toMatchObject({ why: 'missing', blocking: false, dueBy: expect.any(String) })
    expect((await online(thabo)).status).toBe(200)
    // Grace over: blocked until it's given.
    await save({ newItemGraceDays: 0 })
    const blocked = await online(thabo)
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.message).toMatch(/prdp/i)
    expect((await call('GET', '/v1/rides/driver', undefined, thabo)).body.canGoOnline).toBe(false)
    const items = await driverItems(t, thabo.token, { types: ['express', 'comfort'], requiredOnly: true })
    expect((await call('PUT', '/v1/rides/driver/items', { items: items.map((x) => (x.key === 'prdp' ? { ...x, expiresOn: '2020-01-01' } : x)) }, thabo)).status).toBe(400) // expired
    expect((await call('PUT', '/v1/rides/driver/items', { items }, thabo)).body).toEqual([])
    expect((await online(thabo)).status).toBe(200)
    // Back to optional so the other driver isn't affected.
    await save({ driverItems: (await settings()).driverItems.map((d: any) => (d.key === 'prdp' ? { ...d, required: false } : d)) })
  })

  it('EcoCash rejects one item; the driver replaces only that one', async () => {
    const list = (await t.call('GET', '/admin/v1/rides/drivers?status=approved', undefined, admin)).body
    const d = list.items.find((x: any) => x.userId === palesa.user.id)
    expect(d.items.find((x: any) => x.key === 'car_side')).toMatchObject({ status: 'approved', hasFile: true })
    expect(d.items.find((x: any) => x.key === 'licence_front')).toMatchObject({ expiresOn: expect.any(String), expired: false })
    const file = await t.server.app.inject({ method: 'GET', url: `/admin/v1/rides/drivers/${palesa.user.id}/items/selfie/file`, headers: { authorization: `Bearer ${admin}` } })
    expect(file.headers['content-type']).toBe('image/png')
    expect((await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/items/car_side/reject`, { reason: 'Too dark, take it in daylight' }, admin)).body).toEqual({ ok: true })
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('rides.driver.item.reject')
    const n = await needed(palesa)
    expect(n).toMatchObject([{ key: 'car_side', why: 'rejected', note: 'Too dark, take it in daylight', blocking: true }])
    expect((await online(palesa)).status).toBe(403)
    expect((await call('PUT', '/v1/rides/driver/items', { items: [{ key: 'car_side', uploadId: await upload(palesa) }] }, palesa)).body).toEqual([])
    expect((await online(palesa)).status).toBe(200)
    // Someone else's upload can't be used.
    expect((await call('PUT', '/v1/rides/driver/items', { items: [{ key: 'car_side', uploadId: await upload(lerato) }] }, palesa)).status).toBeGreaterThanOrEqual(400)
    await save({ newItemGraceDays: 7 })
  })

  it('the passenger sees the car photo, never the driver’s documents', async () => {
    const r = (await book(mme, { rideType: 'women' })).body
    const driver = await accept(r.id)
    expect(driver.user.id).toBe(palesa.user.id)
    const view = (await call('GET', `/v1/rides/${r.id}`, undefined, mme)).body
    expect(view.driver.carPhoto).toBe(`/v1/rides/${r.id}/car-photo`)
    const photo = await t.server.app.inject({ method: 'GET', url: view.driver.carPhoto, headers: { authorization: `Bearer ${mme.token}` } })
    expect(photo.statusCode).toBe(200)
    expect(photo.headers['content-type']).toBe('image/png')
    expect((await call('GET', `/v1/rides/${r.id}/car-photo`, undefined, lerato)).status).toBe(404) // not their ride
    const uploads = await db().query<{ key: string; upload_id: string }>(`SELECT key, upload_id FROM ride_driver_items WHERE user_id = $1 AND upload_id IS NOT NULL`, [palesa.user.id])
    const json = JSON.stringify(view)
    for (const u of uploads) expect(json).not.toContain(u.upload_id)
    expect(json).not.toMatch(/licence|selfie|disc/i)
    await call('POST', `/v1/rides/${r.id}/cancel`, {}, mme)
  })
})