import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MockEcoCashServices } from '../src/gateways/ecocash'
import { expirePoints } from '../src/services/loyalty'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// EcoCash Rewards: points on payments (with a cap on sending money), merchant-funded offers, milestones, tiers,
// redemption for cash, airtime and bundles, and expiry — all set in the portal.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }
let cafe: { token: string; user: any }
let chatId: string
const services = new MockEcoCashServices()
const rewards = async () => (await t.call('GET', '/v1/rewards', undefined, lerato.token)).body
const send = (amount: number) => t.call('POST', '/v1/payments/send', { chatId, toUserId: thabo.user.id, amount, pin: '1234', kind: 'money', clientId: crypto.randomUUID() }, lerato.token)
/** A merchant payment straight through the ledger (the payment flows themselves are tested elsewhere). */
const payMerchant = (amountCents: number) =>
  t.server.ctx.tx((q) => t.server.ctx.ledger.transfer(q, { kind: 'merchant', fromUserId: lerato.user.id, toUserId: cafe.user.id, amountCents, label: 'Cafe' }))
const redeem = (rewardId: string) => t.call('POST', '/v1/rewards/redeem', { rewardId, pin: '1234', clientId: crypto.randomUUID() }, lerato.token)

beforeAll(async () => {
  t = await startTestServer({ services })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
  cafe = await t.login(N.cafe, 'business')
  chatId = (await t.call('POST', '/v1/chats', { msisdn: N.thabo }, lerato.token)).body.id
})
afterAll(() => t.close())

describe('EcoCash Rewards', () => {
  it('earns points on payments at the portal rate, starting in the first tier', async () => {
    const before = (await rewards()).points
    await payMerchant(12_000) // M120 at 1 point per M1
    const r = await rewards()
    expect(r.points - before).toBe(120)
    expect(r.tier.key).toBe('bronze')
    expect(r.next).toMatchObject({ tier: { key: 'silver' } })
    expect(r.history[0]).toMatchObject({ kind: 'earn', points: 120, label: 'Cafe' })
  })

  it('caps the points from sending money each day; small payments earn nothing', async () => {
    const before = (await rewards()).points
    await send(30) // 0.5 per M1 → 15
    await send(30) // would be 15 more, capped at 20 a day → 5
    await send(30) // nothing left today
    await send(2) // below the smallest payment
    const r = await rewards()
    // 20 from sending (the cap), plus the active-month bonus: the fifth paid transaction this month.
    expect(r.points - before).toBe(20 + 50)
    expect(r.history.filter((h: any) => h.label === 'Active this month')).toHaveLength(1)
  })

  it('a merchant-funded offer gives extra points until its budget runs out', async () => {
    const now = Date.now()
    const offer = await t.call('POST', '/admin/v1/loyalty-offers', {
      merchantId: cafe.user.id, title: { en: 'Double points at the cafe', st: '' }, extraRate: 1,
      startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 86_400_000).toISOString(), budgetPoints: 150,
    }, admin)
    expect(offer.status).toBe(201)
    expect((await rewards()).offers.map((o: any) => o.title.en)).toEqual(['Double points at the cafe'])
    const before = (await rewards()).points
    await payMerchant(10_000) // 100 + 100 extra
    await payMerchant(10_000) // 100 + 50 extra (budget left)
    const r = await rewards()
    expect(r.points - before).toBe(350)
    expect(r.offers).toEqual([]) // budget used up
    expect((await t.call('GET', '/admin/v1/loyalty-offers', undefined, admin)).body[0]).toMatchObject({ givenPoints: 150, active: false })
  })

  it('gives milestone bonuses once', async () => {
    const [ecosure] = await t.server.db.query<{ id: string }>(`SELECT id FROM users WHERE biller = 'ecosure'`)
    const premium = () => t.server.ctx.tx((q) => t.server.ctx.ledger.transfer(q, { kind: 'ecosure', fromUserId: lerato.user.id, toUserId: ecosure.id, amountCents: 1000, label: 'EcoSure premium' }))
    const before = (await rewards()).points
    await premium()
    await premium()
    const r = await rewards()
    expect(r.history.filter((h: any) => h.label === 'First EcoSure cover')).toHaveLength(1)
    // 2 × M10 at 2 per M1 = 40 and the first-cover bonus 200 (the active-month bonus was already given this month).
    expect(r.points - before).toBe(40 + 200)
  })

  it('moves up a tier, which boosts what is earned', async () => {
    await t.server.db.query(`INSERT INTO loyalty_entries (id, user_id, kind, points, label) VALUES ('adj-boost', $1, 'bonus', 1000, 'Test boost')`, [lerato.user.id])
    const r = await rewards()
    expect(r.tier.key).toBe('silver')
    const before = r.points
    await payMerchant(10_000) // 100 × 1.25
    expect((await rewards()).points - before).toBe(125)
  })

  it('redeems for cash into the wallet, airtime and bundles; not without enough points', async () => {
    expect((await t.call('POST', '/v1/rewards/redeem', { rewardId: 'cash-10', pin: '0000', clientId: crypto.randomUUID() }, lerato.token)).body.error.code).toBe('WRONG_PIN')
    const wallet = await balanceOf(t, lerato.token)
    const before = (await rewards()).points
    const cash = await redeem('cash-10')
    expect(cash.status).toBe(200)
    expect(cash.body.points).toBe(before - 1000)
    expect(await balanceOf(t, lerato.token)).toBe(wallet + 10)
    expect((await redeem('airtime-5')).status).toBe(200)
    expect(services.calls.at(-1)).toMatchObject({ code: 'AIRTIME', amountCents: 500, values: { number: '62000021', amount: '5' } })
    expect((await redeem('bundle-w1gb')).body.error).toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('You need 2,500 points') })
  })

  it('expires old points, oldest first', async () => {
    const before = (await rewards()).points
    // Redemptions already used the oldest points; make everything earned so far old: what's left expires.
    await t.server.db.query(`UPDATE loyalty_entries SET expires_at = now() - interval '1 day' WHERE user_id = $1 AND points > 0`, [lerato.user.id])
    await expirePoints(t.server.db)
    const r = await rewards()
    expect(before).toBeGreaterThan(0)
    expect(r.points).toBe(0)
    expect(r.history[0]).toMatchObject({ kind: 'expire' })
    await expirePoints(t.server.db)
    expect((await rewards()).points).toBe(r.points) // not twice
  })

  it('the portal sets rates and rewards and sees the programme’s numbers', async () => {
    const s = (await t.call('GET', '/admin/v1/loyalty-settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/loyalty-settings', { ...s, rates: { ...s.rates, send: 0 } }, admin)
    expect(saved.body.rates.send).toBe(0)
    expect((await t.call('PUT', '/admin/v1/loyalty-settings', { ...s, tiers: [{ ...s.tiers[0], minPoints: 10 }] }, admin)).status).toBe(400)
    const sum = (await t.call('GET', '/admin/v1/loyalty-summary', undefined, admin)).body
    expect(sum).toMatchObject({ members: expect.any(Number), pointsOutstanding: expect.any(Number), byTier: expect.arrayContaining([expect.objectContaining({ key: 'silver', members: 1 })]) })
    expect(sum.liability).toBeCloseTo(sum.pointsOutstanding / 100, 1)
  })
})
