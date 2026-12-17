import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { maseruToday, sweepStays } from '../src/services/stays'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let thabo: { token: string; user: any }
let lerato: { token: string; user: any }
let owner: { token: string; user: any }
let owner2: { token: string; user: any }
let admin: string
let testProp: string
let testRoom: string

const DAY = 86_400_000
const today = maseruToday()
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const weekend = (d: string) => [5, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())
/** The first Thursday at least `from` days ahead. */
const thursdayAfter = (from: number) => { let d = addDays(today, from); while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 4) d = addDays(d, 1); return d }

const book = (token: string, body: Record<string, unknown>) => t.call('POST', '/v1/stays/bookings', {
  propertyId: testProp, roomId: testRoom, rooms: 1, adults: 2, children: 0, guestName: 'Thabo Guest', pin: '1234', clientId: crypto.randomUUID(), ...body,
}, token)

beforeAll(async () => {
  t = await startTestServer()
  thabo = await t.login(N.thabo)
  lerato = await t.login(N.lerato)
  owner = await t.login('+26662888041', 'business')
  owner2 = await t.login('+26662888042', 'business')
  admin = await t.adminLogin()
  // A test place with one room (500 a night, 800 on Friday and Saturday nights), free cancellation 2 days before.
  const p = await t.call('POST', '/admin/v1/stays/properties', {
    ownerCode: '3001', name: 'Test Pod Hotel', type: 'hotel', district: 'Berea', town: 'Teyateyaneng', address: 'TY', description: 'Test',
    photos: [], amenities: ['wifi'], checkInTime: '14:00', checkOutTime: '10:00', freeCancelDays: 2, published: true,
  }, admin)
  expect(p.status).toBe(201)
  testProp = p.body.id
  const r = await t.call('POST', `/admin/v1/stays/properties/${testProp}/rooms`, {
    name: 'Pod', adults: 2, children: 0, beds: '1 double', price: 500, weekendPrice: 800, quantity: 1, photos: [], enabled: true, sort: 0,
  }, admin)
  expect(r.status).toBe(201)
  testRoom = r.body.id
})
afterAll(() => t.close())

describe('hotels & stays: search', () => {
  it('lists the demo places and the test place; prices for the stay use the weekend price', async () => {
    const all = await t.call('GET', '/v1/stays', undefined, thabo.token)
    expect(all.status).toBe(200)
    expect(all.body.results.length).toBeGreaterThanOrEqual(6)
    const thu = thursdayAfter(10)
    const r = await t.call('GET', `/v1/stays?district=Berea&checkIn=${thu}&checkOut=${addDays(thu, 3)}&adults=2`, undefined, thabo.token)
    expect(r.body.nights).toBe(3)
    expect(r.body.results).toEqual([expect.objectContaining({ roomName: 'Pod', total: 500 + 800 + 800, roomsLeft: 1 })])
    const d = await t.call('GET', `/v1/stays/properties/${testProp}?checkIn=${thu}&checkOut=${addDays(thu, 3)}`, undefined, thabo.token)
    expect(d.body.rooms[0]).toMatchObject({ available: 1, stayPrice: 2100 })
  })

  it('too many guests for the room type: not offered', async () => {
    const thu = thursdayAfter(10)
    const r = await t.call('GET', `/v1/stays?district=Berea&checkIn=${thu}&checkOut=${addDays(thu, 1)}&adults=3`, undefined, thabo.token)
    expect(r.body.results).toEqual([])
  })

  it('blocked dates hide the place; only the owner can block', async () => {
    const from = addDays(today, 40)
    expect((await t.call('POST', '/v1/stays/host/blocks', { propertyId: testProp, from, to: addDays(from, 2) }, owner2.token)).status).toBe(403)
    const b = await t.call('POST', '/v1/stays/host/blocks', { propertyId: testProp, from, to: addDays(from, 2), reason: 'Painting' }, owner.token)
    expect(b.status).toBe(201)
    const r = await t.call('GET', `/v1/stays?district=Berea&checkIn=${addDays(from, 1)}&checkOut=${addDays(from, 3)}`, undefined, thabo.token)
    expect(r.body.results).toEqual([])
    expect((await book(thabo.token, { checkIn: from, checkOut: addDays(from, 1) })).status).toBe(409)
    expect((await t.call('DELETE', `/v1/stays/host/blocks/${b.body.id}`, undefined, owner.token)).status).toBe(204)
  })
})

describe('hotels & stays: booking, money and cancelling', () => {
  it('books and holds the money; the last room can’t be booked twice; cancel in the free window refunds it all', async () => {
    const thu = thursdayAfter(10)
    const before = await balanceOf(t, thabo.token)
    const ownerBefore = await balanceOf(t, owner.token)
    const r = await book(thabo.token, { checkIn: thu, checkOut: addDays(thu, 3) })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'confirmed', total: 2100, nights: 3, canCancel: true, refundIfCancelled: 2100, released: false })
    expect(r.body.reference).toMatch(/^ST-\d{6}$/)
    expect(r.body.code).toMatch(/^\d{6}$/)
    expect(await balanceOf(t, thabo.token)).toBe(before - 2100)
    expect(await balanceOf(t, owner.token)).toBe(ownerBefore) // held, not paid yet

    // Overlapping the Friday night: no room left.
    const clash = await book(lerato.token, { checkIn: addDays(thu, 1), checkOut: addDays(thu, 2), guestName: 'Lerato' })
    expect(clash.status).toBe(409)
    const s = await t.call('GET', `/v1/stays?district=Berea&checkIn=${addDays(thu, 1)}&checkOut=${addDays(thu, 2)}`, undefined, lerato.token)
    expect(s.body.results).toEqual([])
    // The night after check-out is free.
    expect((await t.call('GET', `/v1/stays?district=Berea&checkIn=${addDays(thu, 3)}&checkOut=${addDays(thu, 4)}`, undefined, lerato.token)).body.results).toHaveLength(1)

    const c = await t.call('POST', `/v1/stays/bookings/${r.body.id}/cancel`, {}, thabo.token)
    expect(c.status).toBe(200)
    expect(c.body).toMatchObject({ status: 'cancelled', refunded: 2100 })
    expect(await balanceOf(t, thabo.token)).toBe(before)
    expect(await balanceOf(t, owner.token)).toBe(ownerBefore)
  })

  it('wrong PIN and insufficient funds are refused', async () => {
    const d = thursdayAfter(20)
    expect((await book(thabo.token, { checkIn: d, checkOut: addDays(d, 1), pin: '0000' })).body.error.code).toBe('WRONG_PIN')
    const palesa = await t.login(N.palesa) // M85
    expect((await book(palesa.token, { checkIn: d, checkOut: addDays(d, 1), guestName: 'Palesa' })).body.error.code).toBe('INSUFFICIENT_FUNDS')
  })

  it('late cancel keeps the late-cancel share (default 100%), paid to the property less commission', async () => {
    const tomorrow = addDays(today, 1)
    const price = weekend(tomorrow) ? 800 : 500
    const before = await balanceOf(t, thabo.token)
    const ownerBefore = await balanceOf(t, owner.token)
    const r = await book(thabo.token, { checkIn: tomorrow, checkOut: addDays(tomorrow, 1) })
    expect(r.status).toBe(201)
    expect(r.body.freeCancelUntil).toBeNull()
    expect(r.body.refundIfCancelled).toBe(0)
    const c = await t.call('POST', `/v1/stays/bookings/${r.body.id}/cancel`, {}, thabo.token)
    expect(c.body.status).toBe('cancelled')
    expect(await balanceOf(t, thabo.token)).toBe(before - price)
    expect(await balanceOf(t, owner.token)).toBe(ownerBefore + price * 0.9)
  })

  it('check-in with the guest’s code pays the property (less 10%); only that owner, only the right code', async () => {
    const price = weekend(today) ? 800 : 500
    const ownerBefore = await balanceOf(t, owner.token)
    const r = await book(thabo.token, { checkIn: today, checkOut: addDays(today, 1) })
    expect(r.status).toBe(201)
    const code = r.body.code
    expect((await t.call('POST', '/v1/stays/host/check-in', { code }, owner2.token)).status).toBe(404)
    const wrong = code === '000000' ? '111111' : '000000'
    expect((await t.call('POST', '/v1/stays/host/check-in', { code: wrong }, owner.token)).status).toBe(404)
    const host = await t.call('GET', '/v1/stays/host', undefined, owner.token)
    expect(host.body.arrivals.some((b: any) => b.id === r.body.id)).toBe(true)
    expect(host.body.arrivals[0].code).toBeUndefined() // hosts never see the code
    const ok = await t.call('POST', '/v1/stays/host/check-in', { code: `moqoqo://stay/${code}` }, owner.token)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ status: 'checked_in', released: true, payout: price * 0.9 })
    expect(await balanceOf(t, owner.token)).toBe(ownerBefore + price * 0.9)
    expect((await t.call('POST', '/v1/stays/host/check-in', { code }, owner.token)).status).toBe(409)

    // After the stay: review once; the portal can hide it.
    await t.server.db.query(`UPDATE stay_bookings SET check_in = check_in - 3, check_out = check_out - 3 WHERE id = $1`, [r.body.id])
    const rev = await t.call('POST', `/v1/stays/bookings/${r.body.id}/review`, { rating: 5, comment: 'Lovely' }, thabo.token)
    expect(rev.body.review).toEqual({ rating: 5, comment: 'Lovely' })
    expect((await t.call('POST', `/v1/stays/bookings/${r.body.id}/review`, { rating: 4 }, thabo.token)).status).toBe(409)
    const d = await t.call('GET', `/v1/stays/properties/${testProp}`, undefined, lerato.token)
    expect(d.body).toMatchObject({ rating: 5, reviews: 1 })
    expect((await t.call('POST', `/admin/v1/stays/reviews/${r.body.id}/hide`, { hidden: true }, admin)).status).toBe(200)
    expect((await t.call('GET', `/v1/stays/properties/${testProp}`, undefined, lerato.token)).body.reviews).toBe(0)
  })

  it('auto-release: nobody checked in, the guest didn’t report a problem', async () => {
    const props = (await t.call('GET', '/admin/v1/stays/properties', undefined, admin)).body
    const gh = props.find((p: any) => p.name === 'Lithabaneng Garden Guest House')
    const room = gh.rooms.find((r: any) => r.name === 'Double room')
    const ownerBefore = await balanceOf(t, owner.token)
    const r = await book(thabo.token, { propertyId: gh.id, roomId: room.id, checkIn: today, checkOut: addDays(today, 1) })
    expect(r.status).toBe(201)
    expect(await sweepStays(t.server.ctx)).toBe(0) // not yet
    expect(await sweepStays(t.server.ctx, new Date(Date.now() + 2 * DAY))).toBe(1)
    const after = await t.call('GET', `/v1/stays/bookings/${r.body.id}`, undefined, thabo.token)
    expect(after.body).toMatchObject({ status: 'completed', released: true })
    expect(await balanceOf(t, owner.token)).toBeCloseTo(ownerBefore + r.body.payout, 2)
  })

  it('a dispute holds the money until the portal decides', async () => {
    const d = addDays(today, 15)
    const before = await balanceOf(t, thabo.token)
    const r = await book(thabo.token, { checkIn: d, checkOut: addDays(d, 1) })
    const disp = await t.call('POST', `/v1/stays/bookings/${r.body.id}/dispute`, { reason: 'They said they are full' }, thabo.token)
    expect(disp.body.status).toBe('disputed')
    expect(await sweepStays(t.server.ctx, new Date(Date.now() + 30 * DAY))).toBe(0)
    const res = await t.call('POST', `/admin/v1/stays/bookings/${r.body.id}/resolve`, { outcome: 'refund', note: 'Property confirmed it was overbooked' }, admin)
    expect(res.body).toMatchObject({ status: 'cancelled' })
    expect(await balanceOf(t, thabo.token)).toBe(before)
  })
})

describe('hotels & stays: owners and portal', () => {
  it('owner-only room changes; the portal edits places; unknown owner codes refused', async () => {
    expect((await t.call('PUT', `/v1/stays/host/rooms/${testRoom}`, { enabled: false }, lerato.token)).status).toBe(403)
    expect((await t.call('PUT', `/v1/stays/host/rooms/${testRoom}`, { enabled: true }, owner.token)).status).toBe(200)
    const bad = await t.call('POST', '/admin/v1/stays/properties', {
      ownerCode: '9999', name: 'Nowhere', type: 'hotel', district: 'Berea', town: 'TY', address: '', description: '', photos: [], amenities: [],
      checkInTime: '14:00', checkOutTime: '10:00', freeCancelDays: null, published: true,
    }, admin)
    expect(bad.status).toBe(404)
    const hide = await t.call('PUT', `/admin/v1/stays/properties/${testProp}`, {
      ownerCode: '3001', name: 'Test Pod Hotel', type: 'hotel', district: 'Berea', town: 'Teyateyaneng', address: 'TY', description: 'Test',
      photos: [], amenities: ['wifi'], checkInTime: '14:00', checkOutTime: '10:00', freeCancelDays: 2, published: false,
    }, admin)
    expect(hide.status).toBe(200)
    expect((await t.call('GET', '/v1/stays?district=Berea', undefined, thabo.token)).body.results).toEqual([])
    const host = await t.call('GET', '/v1/stays/host', undefined, owner2.token)
    expect(host.body.properties.map((p: any) => p.name).sort()).toEqual(['Ha Lesia Village Lodge', 'Semonkong Falls Mountain Lodge'])
    expect((await t.call('GET', '/v1/stays/host', undefined, lerato.token)).body.properties).toEqual([])
  })

  it('settings and summary', async () => {
    const s = (await t.call('GET', '/admin/v1/stays/settings', undefined, admin)).body
    expect(s).toMatchObject({ commissionPercent: 10, freeCancelDays: 2, lateCancelKeptPercent: 100 })
    const saved = await t.call('PUT', '/admin/v1/stays/settings', { ...s, commissionPercent: 12 }, admin)
    expect(saved.body.commissionPercent).toBe(12)
    const sum = await t.call('GET', '/admin/v1/stays/summary', undefined, admin)
    expect(sum.status).toBe(200)
    expect(sum.body.bookings30d).toBeGreaterThan(0)
    expect(sum.body.properties).toBeGreaterThanOrEqual(6)
  })
})
