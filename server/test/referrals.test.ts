import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_REFERRALS } from '../src/services/referrals'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// Share & earn: a share code per customer; a new customer who joins with it (or through an SMS invite) rewards both
// when they qualify, in points or cash, with a monthly limit per referrer — all set in the portal.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let cafe: { token: string; user: any }
let n = 0
const home = async (token: string) => (await t.call('GET', '/v1/referrals', undefined, token)).body
const points = async (token: string) => (await t.call('GET', '/v1/rewards', undefined, token)).body.points as number
const claim = (code: string, token: string) => t.call('POST', '/v1/referrals/claim', { code }, token)
const settings = (patch: object) => t.call('PUT', '/admin/v1/referral-settings', { ...DEFAULT_REFERRALS, ...patch }, admin)
/** A brand-new customer. */
async function newcomer(name: string) {
  const msisdn = `+266624${String(40000 + ++n).padStart(5, '0')}`
  expect((await t.call('POST', '/admin/v1/users', { msisdn, name, role: 'customer', pin: '5836' }, admin)).status).toBe(201)
  return t.login(msisdn, 'customer', '5836')
}
const payMerchant = (userId: string, amountCents: number) =>
  t.server.ctx.tx((q) => t.server.ctx.ledger.transfer(q, { kind: 'merchant', fromUserId: userId, toUserId: cafe.user.id, amountCents, label: 'Cafe' }))
const cents = async (token: string) => Math.round((await balanceOf(t, token)) * 100)

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  cafe = await t.login(N.cafe, 'business')
  // Lerato is an established customer (too old to enter a code herself).
  await t.server.ctx.db.query(`UPDATE users SET created_at = now() - interval '1 year' WHERE msisdn = $1`, [N.lerato])
})
afterAll(() => t.close())

describe('Share & earn', () => {
  it('gives each customer a share code and a message to share', async () => {
    const h = await home(lerato.token)
    expect(h.code).toMatch(/^[A-Z2-9]{6}$/)
    expect((await home(lerato.token)).code).toBe(h.code)
    expect(h.message.en).toContain('{code}')
    expect(h.link).toMatch(/^https:/)
    expect(h.canEnterCode).toBe(false) // an old account
    expect((await claim(h.code, lerato.token)).body.error.code).toBe('VALIDATION') // own code
  })

  it('rewards both in points on the friend’s first payment over the minimum', async () => {
    const code = (await home(lerato.token)).code
    const sello = await newcomer('Sello')
    expect((await home(sello.token)).canEnterCode).toBe(true)
    expect((await claim('NOPE12', sello.token)).body.error.code).toBe('NOT_FOUND')
    const after = (await claim(code.toLowerCase(), sello.token)).body
    expect(after).toMatchObject({ canEnterCode: false, referredBy: 'Lerato Mokhothu' })
    expect((await claim(code, sello.token)).body.error.code).toBe('CONFLICT')
    expect((await home(lerato.token)).referrals[0]).toMatchObject({ name: 'Sello', status: 'pending', source: 'code' })

    await t.server.ctx.tx((q) => t.server.ctx.ledger.transfer(q, { kind: 'cashin', fromUserId: null, toUserId: sello.user.id, amountCents: 50_000, label: 'Deposit' }))
    const before = await points(lerato.token)
    await payMerchant(sello.user.id, 500) // M5: under the M10 minimum
    expect((await home(lerato.token)).referrals[0].status).toBe('pending')
    await payMerchant(sello.user.id, 2_000)
    const h = await home(lerato.token)
    expect(h.referrals[0].status).toBe('rewarded')
    expect(h.earned).toEqual({ points: 200, cash: 0 })
    expect((await points(lerato.token)) - before).toBe(200)
    // Sello: the welcome 100, plus the points his payments earned.
    expect(await points(sello.token)).toBe(100 + 5 + 20)
  })

  it('pays cash into both wallets at once when the trigger is joining', async () => {
    expect((await settings({ trigger: 'join', referrer: { kind: 'cash', amount: 10 }, friend: { kind: 'cash', amount: 5 } })).status).toBe(200)
    const code = (await home(lerato.token)).code
    const mine = await cents(lerato.token)
    const mpho = await newcomer('Mpho')
    await claim(code, mpho.token)
    expect((await cents(lerato.token)) - mine).toBe(1_000)
    expect(await cents(mpho.token)).toBe(500)
    expect((await home(lerato.token)).earned).toEqual({ points: 200, cash: 10 })
  })

  it('stops rewarding the referrer at the monthly limit; the friend still gets the welcome', async () => {
    await settings({ trigger: 'join', monthlyCap: 2 }) // Lerato has 2 rewarded this month already
    const code = (await home(lerato.token)).code
    const before = await points(lerato.token)
    const palo = await newcomer('Palo')
    await claim(code, palo.token)
    expect((await home(lerato.token)).referrals[0]).toMatchObject({ name: 'Palo', status: 'capped' })
    expect(await points(lerato.token)).toBe(before)
    expect(await points(palo.token)).toBe(100)
  })

  it('an SMS invite makes the newcomer the inviter’s referral', async () => {
    await settings({ trigger: 'first_payment', monthlyCap: 0 })
    const msisdn = '+26662499001'
    expect((await t.call('POST', '/v1/invites', { msisdn }, lerato.token)).status).toBe(201)
    expect((await t.call('POST', '/admin/v1/users', { msisdn, name: 'Teboho', role: 'customer', pin: '5836' }, admin)).status).toBe(201)
    const teboho = await t.login(msisdn, 'customer', '5836')
    expect((await home(teboho.token)).referredBy).toBe('Lerato Mokhothu')
    expect((await home(lerato.token)).referrals[0]).toMatchObject({ name: 'Teboho', status: 'pending', source: 'invite' })
  })

  it('codes are only for new customers, and someone I brought can’t bring me back', async () => {
    const neo = await newcomer('Neo')
    const neoCode = (await home(neo.token)).code
    expect((await claim(neoCode, lerato.token)).body.error.code).toBe('VALIDATION') // Lerato joined a year ago
    await settings({ enabled: false })
    expect((await claim(neoCode, (await newcomer('Lineo')).token)).body.error.code).toBe('FORBIDDEN')
    await settings({})
  })

  it('the portal sees the totals and the top sharers', async () => {
    const s = (await t.call('GET', '/admin/v1/referral-summary', undefined, admin)).body
    expect(s).toMatchObject({ total: 4, pending: 1, rewarded: 3, pointsGiven: 200 + 100 + 100, cashGiven: 15 })
    expect(s.top[0]).toMatchObject({ user: { name: 'Lerato Mokhothu' }, rewarded: 2, total: 4 })
    expect((await settings({ message: { en: 'no code here', st: '' } })).body.error.code).toBe('VALIDATION')
  })
})
