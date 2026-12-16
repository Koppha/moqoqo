import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { nextStopOrderDate } from '../../shared/api'
import { runDueStopOrders, warnLowFunds } from '../src/services/stopOrders'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let lerato: { token: string; user: any }
let palesa: { token: string; user: any }

beforeAll(async () => {
  t = await startTestServer()
  lerato = await t.login(N.lerato)
  palesa = await t.login(N.palesa)
})
afterAll(() => t.close())

/** Noon in Maseru on a date. */
const at = (ymd: string) => new Date(`${ymd}T10:00:00Z`)
const run = (ymd: string) => runDueStopOrders(t.server.ctx, at(ymd))

describe('schedule dates', () => {
  it('monthly on a day, the last day, and weekly', () => {
    expect(nextStopOrderDate('monthly', 15, '2026-11-07')).toBe('2026-11-15')
    expect(nextStopOrderDate('monthly', 5, '2026-11-07')).toBe('2026-12-05')
    expect(nextStopOrderDate('monthly', 7, '2026-11-07')).toBe('2026-11-07')
    expect(nextStopOrderDate('monthly', 0, '2026-02-03')).toBe('2026-02-28')
    expect(nextStopOrderDate('weekly', 1, '2026-11-07')).toBe('2026-11-09') // Saturday → Monday
    expect(nextStopOrderDate('daily', 0, '2026-11-07')).toBe('2026-11-07')
  })
})

describe('saved bills and people', () => {
  it('saves up to 5 accounts per biller, renames on a repeat, and lists them with the biller', async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await t.call('POST', '/v1/saved-bills', { target: 'lec', account: `0412773190${i}`, nickname: `Meter ${i}` }, lerato.token)).status).toBe(201)
    }
    const sixth = await t.call('POST', '/v1/saved-bills', { target: 'lec', account: '04127731909', nickname: 'Too many' }, lerato.token)
    expect(sixth.body.error.code).toBe('LIMIT_EXCEEDED')
    const renamed = await t.call('POST', '/v1/saved-bills', { target: 'lec', account: '04127731901', nickname: 'Home' }, lerato.token)
    expect(renamed.body).toMatchObject({ nickname: 'Home', billerName: { en: 'LEC' } })
    // Another biller has its own 5.
    const dstv = await t.call('POST', '/v1/saved-bills', { target: 'service:bill-dstv', account: '4123456789', nickname: 'Lounge' }, lerato.token)
    expect(dstv.body).toMatchObject({ billerName: { en: 'DStv' }, account: '4123456789' })
    expect((await t.call('GET', '/v1/saved-bills', undefined, lerato.token)).body).toHaveLength(6)
  })

  it('saves people by number', async () => {
    const r = await t.call('POST', '/v1/saved-recipients', { msisdn: '62555010', nickname: 'Brother' }, lerato.token)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ nickname: 'Brother', user: { msisdn: N.thabo } })
    expect((await t.call('POST', '/v1/saved-recipients', { msisdn: N.lerato }, lerato.token)).status).toBe(400)
  })
})

describe('stop orders', () => {
  it('pays a saved bill on its day without the PIN, then moves to the next month', async () => {
    const bills = (await t.call('GET', '/v1/saved-bills', undefined, lerato.token)).body
    const dstv = bills.find((b: any) => b.target === 'service:bill-dstv')
    const today = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)
    const day = Math.min(28, Number(today.slice(8)))
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'bill', savedBillId: dstv.id, amount: 300, frequency: 'monthly', day, pin: '0000' }, lerato.token)).body.error.code).toBe('WRONG_PIN')
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'bill', savedBillId: dstv.id, amount: 300, frequency: 'monthly', day, pin: '1234' }, lerato.token)
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ label: 'DStv · Lounge', amount: 300, status: 'active' })

    const before = await balanceOf(t, lerato.token)
    const tally = await run(made.body.nextRun)
    expect(tally.paid).toBeGreaterThanOrEqual(1)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before - 300, 2)
    const after = (await t.call('GET', '/v1/stop-orders', undefined, lerato.token)).body.find((o: any) => o.id === made.body.id)
    expect(after.nextRun > made.body.nextRun).toBe(true)
    expect(after.last).toMatchObject({ status: 'paid' })
    // Running again the same day pays nothing more.
    await run(made.body.nextRun)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before - 300, 2)
    // Can't remove a saved bill a stop order pays.
    expect((await t.call('DELETE', `/v1/saved-bills/${dstv.id}`, undefined, lerato.token)).body.error.code).toBe('CONFLICT')
  })

  it('short of money: tries again the next day, then marks it missed and carries on', async () => {
    const rec = await t.call('POST', '/v1/saved-recipients', { msisdn: N.lerato, nickname: 'Lerato' }, palesa.token)
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'send', recipientId: rec.body.id, amount: 300, frequency: 'weekly', day: 3, pin: '1234' }, palesa.token)
    expect(made.status).toBe(201)
    const due = made.body.nextRun
    await run(due)
    let o = (await t.call('GET', '/v1/stop-orders', undefined, palesa.token)).body[0]
    expect(o.last, JSON.stringify(o.last)).toMatchObject({ status: 'retrying' })
    const nextDay = new Date(`${due}T00:00:00Z`)
    nextDay.setUTCDate(nextDay.getUTCDate() + 1)
    await run(nextDay.toISOString().slice(0, 10))
    o = (await t.call('GET', '/v1/stop-orders', undefined, palesa.token)).body[0]
    expect(o.last.status).toBe('failed')
    expect(o.status).toBe('active')
    expect(o.nextRun).toBe(nextStopOrderDate('weekly', 3, nextDay.toISOString().slice(0, 10)))
    const runs = (await t.call('GET', `/v1/stop-orders/${o.id}/runs`, undefined, palesa.token)).body
    expect(runs.map((r: any) => r.status)).toEqual(['failed', 'retrying'])
  })

  it('ends after the number of payments, and can be paused, resumed and cancelled', async () => {
    const lec = (await t.call('GET', '/v1/saved-bills', undefined, lerato.token)).body.find((b: any) => b.nickname === 'Home')
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'bill', savedBillId: lec.id, amount: 20, frequency: 'weekly', day: 1, payments: 1, pin: '1234' }, lerato.token)
    await run(made.body.nextRun)
    const done = (await t.call('GET', '/v1/stop-orders', undefined, lerato.token)).body.find((o: any) => o.id === made.body.id)
    expect(done).toMatchObject({ status: 'ended', remaining: 0 })
    expect((await t.call('PUT', `/v1/stop-orders/${made.body.id}`, { status: 'active' }, lerato.token)).body.error.code).toBe('CONFLICT')

    const again = await t.call('POST', '/v1/stop-orders', { kind: 'bill', savedBillId: lec.id, amount: 20, frequency: 'monthly', day: 0, pin: '1234' }, lerato.token)
    expect((await t.call('PUT', `/v1/stop-orders/${again.body.id}`, { status: 'paused' }, lerato.token)).body.status).toBe('paused')
    const before = await balanceOf(t, lerato.token)
    await run(again.body.nextRun)
    expect(await balanceOf(t, lerato.token)).toBe(before) // paused: not paid
    expect((await t.call('PUT', `/v1/stop-orders/${again.body.id}`, { status: 'active' }, lerato.token)).body.status).toBe('active')
    expect((await t.call('DELETE', `/v1/stop-orders/${again.body.id}`, undefined, lerato.token)).status).toBe(204)
  })
})

describe('airtime, bundles and merchants, as the portal allows', () => {
  const runs = async (id: string, token: string) => (await t.call('GET', `/v1/stop-orders/${id}/runs`, undefined, token)).body
  let admin: string
  beforeAll(async () => {
    admin = await t.adminLogin()
  })

  it('buys airtime for a number every day', async () => {
    const opts = (await t.call('GET', '/v1/stop-orders/options', undefined, lerato.token)).body
    expect(opts).toMatchObject({ enabled: true, kinds: { airtime: true, bundle: true, merchant: true }, frequencies: { daily: true } })
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'airtime', phone: '123', amount: 10, frequency: 'daily', day: 0, pin: '1234' }, lerato.token)).status).toBe(400)
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'airtime', phone: '+266 6200 0021', amount: 10, frequency: 'daily', day: 0, pin: '1234' }, lerato.token)
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ kind: 'airtime', phone: '62000021', label: 'Airtime · 62000021', amount: 10, frequency: 'daily' })
    const before = await balanceOf(t, lerato.token)
    await run(made.body.nextRun)
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before - 10, 2)
    const o = (await t.call('GET', '/v1/stop-orders', undefined, lerato.token)).body.find((x: any) => x.id === made.body.id)
    const next = new Date(`${made.body.nextRun}T00:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    expect(o.nextRun).toBe(next.toISOString().slice(0, 10))
    await t.call('DELETE', `/v1/stop-orders/${made.body.id}`, undefined, lerato.token)
  })

  it('buys a bundle by its price plan code, at the bundle’s price', async () => {
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'bundle', phone: '62000021', pricePlanCode: 'NOPE', frequency: 'weekly', day: 1, pin: '1234' }, lerato.token)).status).toBe(400)
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'bundle', phone: '62000021', pricePlanCode: 'TBC-DATA-DAY-1GB', frequency: 'weekly', day: 1, pin: '1234' }, lerato.token)
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ kind: 'bundle', pricePlanCode: 'TBC-DATA-DAY-1GB', amount: 20 })
    const before = await balanceOf(t, lerato.token)
    await run(made.body.nextRun)
    expect((await runs(made.body.id, lerato.token))[0]).toMatchObject({ status: 'paid' })
    expect(await balanceOf(t, lerato.token)).toBeCloseTo(before - 20, 2)
    await t.call('DELETE', `/v1/stop-orders/${made.body.id}`, undefined, lerato.token)
  })

  it('pays a merchant by its code every month', async () => {
    const [cafe] = await t.server.ctx.db.query<{ code: string }>('SELECT code FROM users WHERE msisdn = $1', [N.cafe])
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'merchant', merchantCode: 'ZZZ999', amount: 50, frequency: 'monthly', day: 1, pin: '1234' }, lerato.token)).status).toBe(404)
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'merchant', merchantCode: cafe.code, amount: 50, frequency: 'monthly', day: 1, pin: '1234' }, lerato.token)
    expect(made.status).toBe(201)
    expect(made.body.merchant).toMatchObject({ code: cafe.code })
    const cafeUser = await t.login(N.cafe, 'business')
    const before = await balanceOf(t, cafeUser.token)
    await run(made.body.nextRun)
    expect(await balanceOf(t, cafeUser.token)).toBeCloseTo(before + 50, 2)
  })

  it('the portal turns kinds and frequencies off, and sets the limits', async () => {
    const s = (await t.call('GET', '/admin/v1/stop-order-settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/stop-order-settings', { ...s, kinds: { ...s.kinds, merchant: false }, frequencies: { ...s.frequencies, daily: false }, maxAmount: 100 }, admin)
    expect(saved.status).toBe(200)
    const [cafe] = await t.server.ctx.db.query<{ code: string }>('SELECT code FROM users WHERE msisdn = $1', [N.cafe])
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'merchant', merchantCode: cafe.code, amount: 50, frequency: 'monthly', day: 1, pin: '1234' }, lerato.token)).body.error.code).toBe('FORBIDDEN')
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'airtime', phone: '62000021', amount: 10, frequency: 'daily', day: 0, pin: '1234' }, lerato.token)).status).toBe(400)
    expect((await t.call('POST', '/v1/stop-orders', { kind: 'airtime', phone: '62000021', amount: 500, frequency: 'weekly', day: 2, pin: '1234' }, lerato.token)).body.error.code).toBe('LIMIT_EXCEEDED')
    const sum = (await t.call('GET', '/admin/v1/stop-order-summary', undefined, admin)).body
    expect(sum.byKind.merchant).toBe(1)
    expect(sum.paid30d).toBeGreaterThanOrEqual(4)
    await t.call('PUT', '/admin/v1/stop-order-settings', s, admin)
  })
})

describe('low funds warning', () => {
  it('warns the day before when the wallet won’t cover what is due, once per date', async () => {
    const rec = (await t.call('GET', '/v1/saved-recipients', undefined, palesa.token)).body[0]
    const made = await t.call('POST', '/v1/stop-orders', { kind: 'send', recipientId: rec.id, amount: 900, frequency: 'weekly', day: 5, pin: '1234' }, palesa.token)
    expect(made.status).toBe(201)
    const dayBefore = new Date(`${made.body.nextRun}T10:00:00Z`)
    dayBefore.setUTCDate(dayBefore.getUTCDate() - 1)
    expect(await warnLowFunds(t.server.ctx, dayBefore)).toBe(1)
    expect(await warnLowFunds(t.server.ctx, dayBefore)).toBe(0) // already warned for that date
    // Lerato can cover a small one: no warning.
    const lec = (await t.call('GET', '/v1/saved-bills', undefined, lerato.token)).body.find((b: any) => b.nickname === 'Home')
    const small = await t.call('POST', '/v1/stop-orders', { kind: 'bill', savedBillId: lec.id, amount: 5, frequency: 'weekly', day: 5, pin: '1234' }, lerato.token)
    expect(small.status).toBe(201)
    expect(await warnLowFunds(t.server.ctx, dayBefore)).toBe(0)
  })
})

describe('named stop orders: pick what to pay, and when to be warned', () => {
  let thabo: { token: string; user: any }
  beforeAll(async () => {
    thabo = await t.login(N.palesa) // a low wallet, so warnings go out
  })

  it('offers LEC and the bill services as billers', async () => {
    const o = (await t.call('GET', '/v1/stop-orders/options', undefined, thabo.token)).body
    expect(o.billers[0]).toMatchObject({ target: 'lec', name: { en: 'LEC' } })
    expect(o.lowFundsWarnDays).toEqual([7, 1])
  })

  it('LEC on the 15th every month, typed in and named; the account is saved too', async () => {
    const r = await t.call('POST', '/v1/stop-orders', {
      kind: 'bill', name: 'LEC for home', billTarget: 'lec', account: '04123456789', amount: 150, frequency: 'monthly', day: 15, pin: '1234',
    }, thabo.token)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ name: 'LEC for home', label: 'LEC · 04123456789', day: 15, warnDays: [7, 1] })
    expect(r.body.nextRun.slice(8)).toBe('15')
    const saved = (await t.call('GET', '/v1/saved-bills', undefined, thabo.token)).body
    expect(saved.some((b: any) => b.account === '04123456789' && b.nickname === 'LEC for home')).toBe(true)
    // Wrong PIN: nothing is saved or set up.
    const bad = await t.call('POST', '/v1/stop-orders', { kind: 'bill', billTarget: 'lec', account: '0499999999', amount: 50, frequency: 'monthly', day: 1, pin: '9999' }, thabo.token)
    expect(bad.status).toBe(403)
    expect((await t.call('GET', '/v1/saved-bills', undefined, thabo.token)).body.some((b: any) => b.account === '0499999999')).toBe(false)
  })

  it('rent to a number every month, with the warnings the person chose', async () => {
    const r = await t.call('POST', '/v1/stop-orders', {
      kind: 'send', name: 'Rent', msisdn: N.mme, amount: 2500, frequency: 'monthly', day: 1, warnDays: [3, 1, 5], pin: '1234',
    }, thabo.token)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ name: 'Rent', warnDays: [3, 1] })
    expect(r.body.recipientId).toBeTruthy()
    // Renamed, and warned a week before as well.
    const u = await t.call('PUT', `/v1/stop-orders/${r.body.id}`, { name: 'House rent', warnDays: [7, 3, 1] }, thabo.token)
    expect(u.body).toMatchObject({ name: 'House rent', warnDays: [7, 3, 1], status: 'active' })
    const off = await t.call('PUT', `/v1/stop-orders/${r.body.id}`, { warnDays: [] }, thabo.token)
    expect(off.body.warnDays).toEqual([])
    await t.call('PUT', `/v1/stop-orders/${r.body.id}`, { warnDays: [7, 1] }, thabo.token)
  })

  it('warns a week before and the day before, by name, when the wallet is short', async () => {
    const list = (await t.call('GET', '/v1/stop-orders', undefined, thabo.token)).body
    const rent = list.find((o: any) => o.name === 'House rent')
    const before = (n: number) => {
      const d = new Date(`${rent.nextRun}T10:00:00Z`)
      d.setUTCDate(d.getUTCDate() - n)
      return d
    }
    const sent: any[] = []
    const notifier = t.server.ctx.notifier
    const orig = notifier.send.bind(notifier)
    notifier.send = (async (n: any) => { sent.push(n); return orig(n) }) as typeof notifier.send
    try {
      expect(await warnLowFunds(t.server.ctx, before(5))).toBe(0) // not a day they chose
      expect(await warnLowFunds(t.server.ctx, before(7))).toBeGreaterThanOrEqual(1)
      expect(sent.some((n) => n.body.includes('House rent') && n.body.includes('in a week'))).toBe(true)
      expect(await warnLowFunds(t.server.ctx, before(7))).toBe(0) // once
      expect(await warnLowFunds(t.server.ctx, before(1))).toBeGreaterThanOrEqual(1)
      expect(sent.some((n) => n.body.includes('House rent') && n.body.includes('tomorrow'))).toBe(true)
    } finally {
      notifier.send = orig
    }
  })

  it('the portal sets the default warnings', async () => {
    const admin = await t.adminLogin()
    const s = (await t.call('GET', '/admin/v1/stop-order-settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/stop-order-settings', { ...s, lowFundsWarnDays: [1, 14] }, admin)
    expect(saved.body.lowFundsWarnDays).toEqual([14, 1])
  })
})
