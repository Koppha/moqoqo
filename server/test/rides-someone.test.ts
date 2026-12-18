import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MockSms } from '../src/notify/gateways'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// Rides for someone else (the rider's number gets the code by SMS; the driver sees only the name) and
// "Ask someone to pay" (the payer approves first, is charged at the end up to a cap; short → the passenger owes).

const HA_ABIA = { name: 'Ha Abia', lat: -29.329, lng: 27.49 }
const MALL = { name: 'Maseru Mall', lat: -29.3297, lng: 27.5063 }
const NEAR = { lat: -29.3292, lng: 27.4905 }
/** Not an EcoCash user: SMS only. */
const STRANGER = '+26658123456'

type Who = { token: string; user: any }
const sms = new MockSms()
let t: TestServer
let admin: string
let lerato: Who // passenger (booker)
let mme: Who // payer
let palesa: Who // rider with EcoCash / second payer
let thabo: Who // the demo driver

const call = (method: string, url: string, body: unknown, who: Who) => t.call(method, url, body, who.token)
const db = () => t.server.ctx.db
const book = (who: Who, extra: Record<string, unknown> = {}) =>
  call('POST', '/v1/rides', { pickup: HA_ABIA, drop: MALL, rideType: 'express', pricing: 'fixed', payMethod: 'wallet_auto', pin: '1234', clientId: crypto.randomUUID(), ...extra }, who)
const setBalance = (who: Who, maloti: number) => db().query('UPDATE users SET balance_cents = $2 WHERE id = $1', [who.user.id, Math.round(maloti * 100)])
const ride = async (id: string, who: Who = lerato) => (await call('GET', `/v1/rides/${id}`, undefined, who)).body
const offers = async () => (await call('GET', '/v1/rides/driver/offers', undefined, thabo)).body as any[]
const lastSmsTo = (to: string) => [...sms.sent].reverse().find((m) => m.to === to)
const tokenFrom = (text: string) => /moqoqo:\/\/rides\/pay\/([a-f0-9]{24})/.exec(text)?.[1]

async function accept(id: string) {
  expect((await offers()).some((o) => o.id === id)).toBe(true)
  const r = await call('POST', `/v1/rides/${id}/accept`, {}, thabo)
  expect(r.status).toBe(200)
  return r.body
}
async function drive(id: string, beforeStart?: () => Promise<unknown>) {
  expect((await call('POST', `/v1/rides/${id}/arrived`, {}, thabo)).body.status).toBe('arrived')
  if (beforeStart) await beforeStart()
  const code = (await ride(id)).code
  expect((await call('POST', `/v1/rides/${id}/start`, { code }, thabo)).body.status).toBe('in_trip')
  const done = await call('POST', `/v1/rides/${id}/complete`, {}, thabo)
  expect(done.status).toBe(200)
  await t.server.ctx.notifier.idle()
  return done.body
}
async function settings(patch: Record<string, unknown>) {
  const s = (await t.call('GET', '/admin/v1/rides/settings', undefined, admin)).body
  const r = await t.call('PUT', '/admin/v1/rides/settings', { ...s, ...patch }, admin)
  expect(r.status).toBe(200)
  return r.body
}

beforeAll(async () => {
  t = await startTestServer({ sms })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  mme = await t.login(N.mme)
  palesa = await t.login(N.palesa)
  thabo = await t.login(N.thabo)
  const s = await settings({ nightMinFare: 18, busyEnabled: false })
  expect(s).toMatchObject({ payerEnabled: true, payerMinutes: 5, payerCapFactor: 1.3 })
  for (const w of [lerato, mme, palesa]) await setBalance(w, 2000)
  expect((await call('POST', '/v1/rides/driver/online', { online: true, at: NEAR }, thabo)).body).toMatchObject({ online: true })
})
afterAll(() => t.close())

describe('booking for someone else', () => {
  it('takes a valid rider number, not your own', async () => {
    expect((await book(lerato, { riderName: 'Nkhono', riderMsisdn: '1234' })).status).toBe(400)
    expect((await book(lerato, { riderName: 'Nkhono', riderMsisdn: N.lerato })).body.error.message).toMatch(/your own number/)
    expect((await book(lerato, { riderMsisdn: STRANGER })).body.error.message).toMatch(/rider’s name/)
  })

  it('the rider gets the driver, car, plate, ETA and code by SMS; the driver sees the name, never the number', async () => {
    const r = await book(lerato, { riderName: 'Nkhono Mpho', riderMsisdn: '5812 3456' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ riderName: 'Nkhono Mpho', riderMsisdn: STRANGER })
    const offer = (await offers()).find((o) => o.id === r.body.id)
    expect(offer).toMatchObject({ riderName: 'Nkhono Mpho' })
    expect(JSON.stringify(offer)).not.toContain('58123456')

    const accepted = await accept(r.body.id)
    expect(accepted.riderName).toBe('Nkhono Mpho')
    expect(JSON.stringify(accepted)).not.toContain('58123456')
    expect(JSON.stringify(await ride(r.body.id, thabo))).not.toContain('58123456')
    await t.server.ctx.notifier.idle()
    const text = lastSmsTo(STRANGER)?.text ?? ''
    const view = await ride(r.body.id)
    expect(text).toContain(view.code)
    expect(text).toContain(view.driver.vehicle.plate)
    expect(text).toContain(view.driver.name.split(' ')[0])
    expect(text).toMatch(/about \d+ min away/)
    expect(text).toContain('Lerato')

    // An EcoCash rider also gets it in the app (their number is still never shown to the driver).
    await drive(r.body.id)
    const r2 = await book(lerato, { riderName: 'Palesa', riderMsisdn: N.palesa })
    await accept(r2.body.id)
    await t.server.ctx.notifier.idle()
    expect(lastSmsTo(N.palesa)?.text).toContain((await ride(r2.body.id)).code)
    expect(JSON.stringify(await ride(r2.body.id, thabo))).not.toContain(N.palesa.slice(4))
    await drive(r2.body.id)
  })
})

describe('ask someone to pay', () => {
  let rideId = ''
  let token = ''

  it('the payer must approve before any driver is asked', async () => {
    expect((await book(lerato, { payMethod: 'payer', payerMsisdn: N.lerato })).body.error.message).toMatch(/own number/)
    expect((await book(lerato, { payMethod: 'payer', payerMsisdn: STRANGER })).body.error.message).toMatch(/EcoCash wallet/)
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme, pin: undefined })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'awaiting_payer', payMethod: 'payer', payRequest: { kind: 'booking', status: 'asked', payerName: expect.any(String) } })
    rideId = r.body.id
    token = r.body.payRequest.token
    expect(r.body.payRequest.appLink).toBe(`moqoqo://rides/pay/${token}`)
    expect(r.body.payRequest.cap).toBeCloseTo(Math.round(r.body.total * 1.3 * 100) / 100, 2)
    // No driver is asked yet.
    expect((await offers()).some((o) => o.id === rideId)).toBe(false)
    expect((await call('POST', `/v1/rides/${rideId}/accept`, {}, thabo)).status).toBe(409)
    // The payer gets an SMS with the link.
    await t.server.ctx.notifier.idle()
    expect(tokenFrom(lastSmsTo(N.mme)?.text ?? '')).toBe(token)
    // Only the payer can open it; it shows who asked and the route, and the cap.
    expect((await call('GET', `/v1/rides/pay/${token}`, undefined, palesa)).status).toBe(404)
    const v = (await call('GET', `/v1/rides/pay/${token}`, undefined, mme)).body
    expect(v).toMatchObject({ status: 'asked', canDecide: true, askedBy: expect.stringContaining('Lerato'), pickup: { name: 'Ha Abia' }, drop: { name: 'Maseru Mall' }, rideTypeName: 'Express' })
    expect(v.cap).toBe(r.body.payRequest.cap)
    expect(JSON.stringify(v)).not.toContain(N.lerato.slice(4))
    // The public page behind the SMS link shows no names or amounts.
    const page = await t.server.app.inject({ method: 'GET', url: `/rp/${token}` })
    expect(page.body).toContain(`moqoqo://rides/pay/${token}`)
    expect(page.body).not.toContain('Lerato')

    expect((await call('POST', `/v1/rides/pay/${token}/approve`, { pin: '0000' }, mme)).status).toBe(403)
    const m0 = await balanceOf(t, mme.token)
    const ok = await call('POST', `/v1/rides/pay/${token}/approve`, { pin: '1234' }, mme)
    expect(ok.body).toMatchObject({ status: 'approved', canDecide: false, sharePath: expect.stringMatching(/^\/r\//) })
    expect(await balanceOf(t, mme.token)).toBe(m0) // nothing moves yet
    expect((await ride(rideId)).status).toBe('requested')
    expect((await offers()).some((o) => o.id === rideId)).toBe(true)
  })

  it('the driver never sees the payer; the payer is charged at the end and both see who paid', async () => {
    const o = (await offers()).find((x) => x.id === rideId)
    expect(o.payMethod).toBe('wallet_auto')
    const accepted = await accept(rideId)
    const mmeName = (await call('GET', '/v1/me', undefined, mme)).body.name as string
    for (const payload of [o, accepted, await ride(rideId, thabo)]) {
      expect(JSON.stringify(payload)).not.toContain(N.mme.slice(4))
      expect(JSON.stringify(payload)).not.toContain(mmeName)
      expect(payload.payMethod).toBe('wallet_auto')
    }
    const l0 = await balanceOf(t, lerato.token)
    const m0 = await balanceOf(t, mme.token)
    const done = await drive(rideId)
    expect(done.paymentStatus).toBe('paid')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(m0 - done.total, 2)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(l0, 2)
    expect((await ride(rideId)).paidBy).toMatchObject({ amount: done.total, name: mmeName.split(' ')[0] })
    const v = (await call('GET', `/v1/rides/pay/${token}`, undefined, mme)).body
    expect(v).toMatchObject({ status: 'paid', paid: done.total })
    expect((await call('GET', '/v1/rides', undefined, mme)).body.payRequests[0]).toMatchObject({ token, status: 'paid' })
    const trips = (await t.call('GET', '/admin/v1/rides/trips', undefined, admin)).body
    expect(trips.items.find((x: any) => x.id === rideId)).toMatchObject({ payMethod: 'payer', payerName: mmeName, payerStatus: 'paid', payerPaid: done.total })
  })

  it('above the cap comes from the passenger’s wallet', async () => {
    await settings({ payerCapFactor: 1 })
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })
    const cap = r.body.payRequest.cap
    expect(cap).toBe(r.body.total)
    await call('POST', `/v1/rides/pay/${r.body.payRequest.token}/approve`, { pin: '1234' }, mme)
    await accept(r.body.id)
    const l0 = await balanceOf(t, lerato.token)
    const m0 = await balanceOf(t, mme.token)
    // 15 minutes of waiting beyond the 5 free: M10 more than the upfront price.
    const done = await drive(r.body.id, () => db().query(`UPDATE rides SET arrived_at = now() - interval '15 minutes' WHERE id = $1`, [r.body.id]))
    expect(done.waiting).toBe(10)
    expect(done.paymentStatus).toBe('paid')
    expect(await balanceOf(t, mme.token)).toBeCloseTo(m0 - cap, 2)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(l0 - 10, 2)
    expect((await ride(r.body.id)).paidBy.amount).toBe(cap)
    await settings({ payerCapFactor: 1.3 })
  })

  it('a payer who is short at the end pays nothing: the driver is paid and the passenger owes it', async () => {
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })
    await call('POST', `/v1/rides/pay/${r.body.payRequest.token}/approve`, { pin: '1234' }, mme)
    await accept(r.body.id)
    await setBalance(mme, 1)
    const d0 = await balanceOf(t, thabo.token)
    const done = await drive(r.body.id)
    expect(done.paymentStatus).toBe('debt')
    expect(await balanceOf(t, mme.token)).toBe(1)
    expect(await balanceOf(t, thabo.token)).toBeCloseTo(d0 + done.total - Math.round(done.total * 5) / 100, 2)
    const home = (await call('GET', '/v1/rides', undefined, lerato)).body
    expect(home.debts).toMatchObject([{ rideId: r.body.id, amount: done.total }])
    expect(home.debts[0].reason).toMatch(/didn’t have enough/)
    expect((await call('GET', '/v1/rides', undefined, mme)).body.debts).toEqual([]) // never the payer's debt
    expect((await ride(r.body.id)).payRequest.status).toBe('short')
    expect((await call('POST', `/v1/rides/debts/${home.debts[0].id}/pay`, { pin: '1234' }, lerato)).body).toEqual({ ok: true })
    await setBalance(mme, 2000)
  })

  it('declined, then the passenger pays another way without booking again', async () => {
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })
    const declined = await call('POST', `/v1/rides/pay/${r.body.payRequest.token}/decline`, {}, mme)
    expect(declined.body).toMatchObject({ status: 'declined', canDecide: false })
    const after = await ride(r.body.id)
    expect(after).toMatchObject({ status: 'awaiting_payer', payRequest: { status: 'declined' } })
    expect((await call('POST', `/v1/rides/pay/${r.body.payRequest.token}/approve`, { pin: '1234' }, mme)).status).toBe(409)
    const switched = await call('POST', `/v1/rides/${r.body.id}/pay-method`, { payMethod: 'cash' }, lerato)
    expect(switched.body).toMatchObject({ status: 'requested', payMethod: 'cash' })
    expect((await offers()).some((o) => o.id === r.body.id)).toBe(true)
    expect((await call('POST', `/v1/rides/${r.body.id}/pay-method`, { payMethod: 'wallet_pin' }, lerato)).status).toBe(409)
    expect((await call('POST', `/v1/rides/${r.body.id}/cancel`, {}, lerato)).body.status).toBe('cancelled')
  })

  it('unanswered in time, then ask someone else', async () => {
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })
    await db().query(`UPDATE ride_pay_requests SET expires_at = now() - interval '1 second' WHERE token = $1`, [r.body.payRequest.token])
    const after = await ride(r.body.id) // runs the sweep
    expect(after).toMatchObject({ status: 'awaiting_payer', payRequest: { status: 'expired' } })
    expect((await call('POST', `/v1/rides/pay/${r.body.payRequest.token}/approve`, { pin: '1234' }, mme)).status).toBe(409)
    const again = await call('POST', `/v1/rides/${r.body.id}/pay-method`, { payMethod: 'payer', payerMsisdn: N.palesa }, lerato)
    expect(again.body).toMatchObject({ status: 'awaiting_payer', payRequest: { status: 'asked' } })
    expect(again.body.payRequest.token).not.toBe(r.body.payRequest.token)
    await t.server.ctx.notifier.idle()
    expect(tokenFrom(lastSmsTo(N.palesa)?.text ?? '')).toBe(again.body.payRequest.token)
    await call('POST', `/v1/rides/pay/${again.body.payRequest.token}/approve`, { pin: '1234' }, palesa)
    expect((await ride(r.body.id)).status).toBe('requested')
    // Cancelling closes the approval; the payer is told nothing was taken.
    await call('POST', `/v1/rides/${r.body.id}/cancel`, {}, lerato)
    expect((await call('GET', `/v1/rides/pay/${again.body.payRequest.token}`, undefined, palesa)).body.status).toBe('cancelled')
  })

  it('a booking nobody pays for ends by itself', async () => {
    const r = await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })
    // The payer doesn't answer: the passenger gets a few minutes to choose another way …
    await db().query(`UPDATE ride_pay_requests SET expires_at = now() - interval '1 second' WHERE token = $1`, [r.body.payRequest.token])
    expect((await ride(r.body.id)).status).toBe('awaiting_payer')
    // … and doesn't: the booking ends, nothing paid.
    await db().query(`UPDATE rides SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.body.id])
    expect((await ride(r.body.id)).status).toBe('expired')
  })

  it('after a "PIN at the end" trip: share a request, the payer pays the total with their PIN', async () => {
    const r = await book(lerato, { payMethod: 'wallet_pin', pin: undefined })
    await accept(r.body.id)
    const done = await drive(r.body.id)
    expect(done.paymentStatus).toBe('awaiting_pin')
    expect((await call('POST', `/v1/rides/${r.body.id}/ask-payer`, { payerMsisdn: STRANGER }, lerato)).status).toBe(400)
    const asked = await call('POST', `/v1/rides/${r.body.id}/ask-payer`, { payerMsisdn: N.mme }, lerato)
    expect(asked.body.payRequest).toMatchObject({ kind: 'after', status: 'asked', cap: done.total })
    const tk = asked.body.payRequest.token
    await t.server.ctx.notifier.idle()
    expect(tokenFrom(lastSmsTo(N.mme)?.text ?? '')).toBe(tk)
    // Short: refused, nothing taken; top up and try again within the time.
    await setBalance(mme, 1)
    expect((await call('POST', `/v1/rides/pay/${tk}/approve`, { pin: '1234' }, mme)).status).toBe(422)
    expect((await call('GET', `/v1/rides/pay/${tk}`, undefined, mme)).body).toMatchObject({ status: 'asked', canDecide: true })
    await setBalance(mme, 2000)
    const l0 = await balanceOf(t, lerato.token)
    const paid = await call('POST', `/v1/rides/pay/${tk}/approve`, { pin: '1234' }, mme)
    expect(paid.body).toMatchObject({ status: 'paid', paid: done.total })
    expect(await balanceOf(t, mme.token)).toBeCloseTo(2000 - done.total, 2)
    expect(await balanceOf(t, lerato.token)).toBe(l0)
    expect(await ride(r.body.id)).toMatchObject({ paymentStatus: 'paid', paidBy: { amount: done.total } })
    expect((await call('POST', `/v1/rides/${r.body.id}/pay`, { pin: '1234' }, lerato)).status).toBe(409)
  })

  it('portal settings are audited and can switch it off', async () => {
    await settings({ payerEnabled: false })
    expect((await book(lerato, { payMethod: 'payer', payerMsisdn: N.mme })).body.error.message).toMatch(/isn’t available/)
    expect((await call('GET', '/v1/rides', undefined, lerato)).body.payerEnabled).toBe(false)
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('someone else pays off')
    await settings({ payerEnabled: true })
  })
})
