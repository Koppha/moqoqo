import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_RIDES, ageOn, isNight, minFareAt } from '../src/services/rides'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const HA_ABIA = { name: 'Ha Abia', lat: -29.329, lng: 27.49 }
const MALL = { name: 'Maseru Mall', lat: -29.3297, lng: 27.5063 }

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }
let palesa: { token: string; user: any }
let mme: { token: string; user: any }

const call = (method: string, url: string, body: unknown, who: { token: string }) => t.call(method, url, body, who.token)
const request = (fare: number, who = lerato) => call('POST', '/v1/rides', { pickup: HA_ABIA, drop: MALL, fare, pin: '1234', clientId: crypto.randomUUID() }, who)
const upload = async (who: { token: string }) => (await call('POST', '/v1/ecosure/uploads', { fileName: 'doc.png', contentType: 'image/png', base64: PNG }, who)).body.id
const online = (who: { token: string }) => call('POST', '/v1/rides/driver/online', { online: true, at: { lat: -29.3292, lng: 27.4905 } }, who)

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
  palesa = await t.login(N.palesa)
  mme = await t.login(N.mme)
  // Fixed minimums for the tests, whatever the time of day (the defaults are M18 / M50).
  const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
  expect(s).toMatchObject({ dayMinFare: 18, nightMinFare: 50, commissionPercent: 5, radiusKm: 5 })
  // Same minimum day and night so the trip tests don't depend on the clock (minFareAt is tested on its own).
  expect((await t.call('PUT', '/admin/v1/rides/settings', { ...s, nightMinFare: 18 }, admin)).status).toBe(200)
})
afterAll(() => t.close())

describe('fares', () => {
  it('minimum fare: M18 by day (06:00–20:59), M50 by night (21:00–05:59), Lesotho time', () => {
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T10:00:00Z'))).toBe(18) // 12:00
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T18:59:00Z'))).toBe(18) // 20:59
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T19:00:00Z'))).toBe(50) // 21:00
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T03:59:00Z'))).toBe(50) // 05:59
    expect(minFareAt(DEFAULT_RIDES, new Date('2026-12-16T04:00:00Z'))).toBe(18) // 06:00
    expect(isNight({ nightStartHour: 1, nightEndHour: 4 }, new Date('2026-12-16T00:30:00Z'))).toBe(true) // 02:30
  })

  it('refuses an offer below the minimum, with the minimum in the message', async () => {
    const r = await request(10)
    expect(r.status).toBe(400)
    expect(r.body.error.message).toMatch(/minimum fare .* is M18\.00/)
  })

  it('quotes distance, a suggested fare and nearby online drivers', async () => {
    await online(thabo)
    const q = (await call('POST', '/v1/rides/quote', { pickup: HA_ABIA, drop: MALL }, lerato)).body
    expect(q.distanceKm).toBeGreaterThan(1)
    expect(q.suggestedFare).toBeGreaterThanOrEqual(q.minFare)
    expect(q.drivers.length).toBe(1)
  })
})

describe('drivers', () => {
  it('must be 21 or older, and approved by ETL before going online', async () => {
    const body = (dob: string) => ({
      dateOfBirth: dob, licenceNumber: 'LS-DL-55555', vehicle: { make: 'Honda', model: 'Fit', colour: 'Blue', plate: 'b 777 c', year: 2015 },
    })
    const young = await call('POST', '/v1/rides/driver/register', { ...body('2010-01-01'), licenceUploadId: await upload(palesa), discUploadId: await upload(palesa) }, palesa)
    expect(young.status).toBe(400)
    expect(young.body.error.message).toMatch(/21/)
    const ok = await call('POST', '/v1/rides/driver/register', { ...body('1995-05-20'), licenceUploadId: await upload(palesa), discUploadId: await upload(palesa) }, palesa)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ status: 'pending', vehicle: { plate: 'B 777 C' } })
    expect((await online(palesa)).status).toBe(403)

    const list = (await t.call('GET', '/admin/v1/rides/drivers?status=pending', undefined, admin)).body
    const d = list.items.find((x: any) => x.userId === palesa.user.id)
    expect(d).toMatchObject({ age: ageOn('1995-05-20'), hasLicencePhoto: true, hasDiscPhoto: true })
    const file = await t.server.app.inject({ method: 'GET', url: `/admin/v1/rides/drivers/${palesa.user.id}/files/licence`, headers: { authorization: `Bearer ${admin}` } })
    expect(file.statusCode).toBe(200)
    expect(file.headers['content-type']).toBe('image/png')
    expect((await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/decision`, { status: 'rejected' }, admin)).status).toBe(400) // needs a reason
    const approved = await t.call('POST', `/admin/v1/rides/drivers/${palesa.user.id}/decision`, { status: 'approved' }, admin)
    expect(approved.body.status).toBe('approved')
    const audit = (await t.call('GET', '/admin/v1/audit', undefined, admin)).body
    expect(JSON.stringify(audit)).toContain('rides.driver.approved')
    expect((await online(palesa)).body).toMatchObject({ status: 'approved', online: true })
  })
})

describe('a trip', () => {
  let rideId = ''
  let leratoBefore = 0
  let driverBefore = new Map<string, number>()

  it('holds the fare when the ride is requested (PIN)', async () => {
    leratoBefore = await balanceOf(t, lerato.token)
    expect((await call('POST', '/v1/rides', { pickup: HA_ABIA, drop: MALL, fare: 60, pin: '0000', clientId: crypto.randomUUID() }, lerato)).status).toBe(403)
    const r = await request(60)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ as: 'passenger', status: 'requested', fare: 60 })
    expect(r.body.code).toMatch(/^\d{4}$/)
    rideId = r.body.id
    expect(await balanceOf(t, lerato.token)).toBe(leratoBefore - 60)
    expect((await request(60)).status).toBe(409) // one ride at a time
  })

  it('shows the request to nearby drivers without the passenger’s number', async () => {
    await online(thabo)
    await online(palesa)
    const offers = (await call('GET', '/v1/rides/driver/offers', undefined, thabo)).body
    const o = offers.find((x: any) => x.id === rideId)
    expect(o).toMatchObject({ fare: 60, payout: 57, passenger: { name: 'Lerato' } })
    expect(JSON.stringify(offers)).not.toContain(N.lerato)
    expect(JSON.stringify(offers)).not.toContain(N.lerato.slice(4))
  })

  it('the first driver to accept wins', async () => {
    driverBefore = new Map([[thabo.user.id, await balanceOf(t, thabo.token)], [palesa.user.id, await balanceOf(t, palesa.token)]])
    const [a, b] = await Promise.all([call('POST', `/v1/rides/${rideId}/accept`, {}, thabo), call('POST', `/v1/rides/${rideId}/accept`, {}, palesa)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.status === 200 ? thabo : palesa
    const loser = winner === thabo ? palesa : thabo
    expect((a.status === 200 ? b : a).body.error.message).toMatch(/Another driver/)
    const view = (await call('GET', `/v1/rides/${rideId}`, undefined, winner)).body
    expect(view).toMatchObject({ as: 'driver', status: 'accepted', passenger: { name: 'Lerato' } })
    expect(view.code).toBeUndefined()
    expect(JSON.stringify(view)).not.toContain(N.lerato.slice(4))
    expect((await call('GET', `/v1/rides/${rideId}`, undefined, loser)).status).toBe(404)
    const passengerView = (await call('GET', `/v1/rides/${rideId}`, undefined, lerato)).body
    expect(passengerView.driver).toMatchObject({ vehicle: { plate: expect.any(String) } })
    expect(passengerView.driver.etaMinutes).toBeGreaterThanOrEqual(1)
    ;(globalThis as any).winner = winner
  })

  it('starts only with the passenger’s ride code', async () => {
    const winner = (globalThis as any).winner as typeof thabo
    expect((await call('POST', `/v1/rides/${rideId}/arrived`, {}, winner)).body.status).toBe('arrived')
    const wrong = await call('POST', `/v1/rides/${rideId}/start`, { code: '99999' }, winner)
    expect(wrong.status).toBe(400)
    const code = (await call('GET', `/v1/rides/${rideId}`, undefined, lerato)).body.code
    expect((await call('POST', `/v1/rides/${rideId}/start`, { code }, winner)).body.status).toBe('in_trip')
    expect((await call('POST', `/v1/rides/${rideId}/cancel`, {}, lerato)).status).toBe(409) // too late to cancel
  })

  it('completing pays the driver 95% and keeps 5% for ETL', async () => {
    const winner = (globalThis as any).winner as typeof thabo
    const done = await call('POST', `/v1/rides/${rideId}/complete`, {}, winner)
    expect(done.body).toMatchObject({ status: 'completed', payout: 57, canRate: true })
    expect(await balanceOf(t, winner.token)).toBe(driverBefore.get(winner.user.id)! + 57)
    expect(await balanceOf(t, lerato.token)).toBe(leratoBefore - 60)
    const tx = (await t.call('GET', '/v1/transactions?limit=1', undefined, winner.token)).body[0]
    expect(tx).toMatchObject({ kind: 'ride_payout', amount: 57 })
    // Both rate each other.
    expect((await call('POST', `/v1/rides/${rideId}/rate`, { stars: 5, comment: 'Safe driver' }, lerato)).body).toMatchObject({ myStars: 5, canRate: false })
    expect((await call('POST', `/v1/rides/${rideId}/rate`, { stars: 4 }, winner)).body.myStars).toBe(4)
    expect((await call('POST', `/v1/rides/${rideId}/rate`, { stars: 1 }, lerato)).status).toBe(409)
    const report = await call('POST', `/v1/rides/${rideId}/report`, { reason: 'lost_item', detail: 'Left my umbrella' }, lerato)
    expect(report.body).toEqual({ ok: true })
  })
})

describe('money back', () => {
  it('cancelling before pickup gives the whole fare back', async () => {
    const before = await balanceOf(t, mme.token)
    const r = await request(40, mme)
    expect(await balanceOf(t, mme.token)).toBe(before - 40)
    const c = await call('POST', `/v1/rides/${r.body.id}/cancel`, { reason: 'Changed my mind' }, mme)
    expect(c.body).toMatchObject({ status: 'cancelled', cancelledBy: 'passenger' })
    expect(await balanceOf(t, mme.token)).toBe(before)
  })

  it('a raised fare is held too; a request nobody takes expires and is refunded', async () => {
    const before = await balanceOf(t, mme.token)
    const r = await request(40, mme)
    const raised = await call('POST', `/v1/rides/${r.body.id}/fare`, { fare: 55, pin: '1234' }, mme)
    expect(raised.body.fare).toBe(55)
    expect(await balanceOf(t, mme.token)).toBe(before - 55)
    await t.server.ctx.db.query(`UPDATE rides SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.body.id])
    expect((await call('GET', `/v1/rides/${r.body.id}`, undefined, mme)).body.status).toBe('expired')
    expect(await balanceOf(t, mme.token)).toBe(before)
    expect((await call('POST', `/v1/rides/${r.body.id}/accept`, {}, thabo)).status).toBe(409)
  })

  it('a driver who can’t make it sends the request back out', async () => {
    const r = await request(45, mme)
    expect((await call('POST', `/v1/rides/${r.body.id}/accept`, {}, thabo)).status).toBe(200)
    const back = await call('POST', `/v1/rides/${r.body.id}/cancel`, { reason: 'Flat tyre' }, thabo)
    expect(back.status).toBe(404) // no longer theirs to see
    const view = (await call('GET', `/v1/rides/${r.body.id}`, undefined, mme)).body
    expect(view.status).toBe('requested')
    const offers = (await call('GET', '/v1/rides/driver/offers', undefined, thabo)).body
    expect(offers.some((o: any) => o.id === r.body.id)).toBe(false) // they turned it down
    await call('POST', `/v1/rides/${r.body.id}/cancel`, {}, mme)
  })
})

describe('portal', () => {
  it('summary, trips, reports and settings', async () => {
    const s = (await t.call('GET', '/admin/v1/rides/summary', undefined, admin)).body
    expect(s.tripsToday).toBeGreaterThanOrEqual(1)
    expect(s.commissionMonth).toBe(3)
    expect(s.topRoutes[0]).toMatchObject({ from: 'Ha Abia', to: 'Maseru Mall', trips: 1 })
    const trips = (await t.call('GET', '/admin/v1/rides/trips?status=completed', undefined, admin)).body
    expect(trips.items[0]).toMatchObject({ status: 'completed', fare: 60, commission: 3, driverStars: 5 })
    const reports = (await t.call('GET', '/admin/v1/rides/reports?status=open', undefined, admin)).body
    expect(reports[0]).toMatchObject({ reason: 'lost_item', reporterRole: 'passenger' })
    expect((await t.call('POST', `/admin/v1/rides/reports/${reports[0].id}/close`, { resolution: 'Driver returned it' }, admin)).body).toEqual({ ok: true })

    const settings = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/rides/settings', { ...settings, commissionPercent: 10, dayMinFare: 20, nightMinFare: 20 }, admin)
    expect(saved.body).toMatchObject({ commissionPercent: 10, dayMinFare: 20 })
    expect((await t.call('PUT', '/admin/v1/rides/settings', { ...settings, nightMinFare: 5 }, admin)).status).toBe(400)
    const home = (await call('GET', '/v1/rides', undefined, lerato)).body
    expect(home).toMatchObject({ minFare: 20, driverStatus: null })
    expect((await request(19)).status).toBe(400)
    const r = await request(20)
    expect((await call('GET', '/v1/rides/driver/offers', undefined, palesa)).body.find((o: any) => o.id === r.body.id)).toMatchObject({ payout: 18 })
  })
})
