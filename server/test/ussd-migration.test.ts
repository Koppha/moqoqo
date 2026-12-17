import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MockSms } from '../src/notify/gateways'
import { MODEL_DEFAULTS } from '../src/services/ai'
import { categoryOf, evaluateCustomer, inHoldout, inQuietHours, recordUssdEvents, scorePersona, type MigrationParams } from '../src/services/ussdMigration'
import type { PersonaFeatures } from '../../shared/api'
import { N, startTestServer, type TestServer } from './helpers'

// USSD → EcoCash App migration: personas and propensity, triggers, next best action and channel, cool-down and
// weekly cap, holdout and shadow, the reward once on completing it in the app, campaign budgets, audited settings.

const HOUR = 3_600_000
const P = MODEL_DEFAULTS.app_migration.params as unknown as MigrationParams
const sms = new MockSms()
let t: TestServer
let admin: string
let palesa: { token: string; user: any }
let thabo: { token: string; user: any }

const db = () => t.server.ctx.db
const ctx = () => t.server.ctx
const userRow = async (msisdn: string) => (await db().query<any>('SELECT * FROM users WHERE msisdn = $1', [msisdn]))[0]
const settings = (body: Record<string, unknown>) =>
  t.call('PUT', '/admin/v1/app-migration/settings', { mode: 'active', params: {}, note: 'test change', linkBase: 'https://ecocash.test', ...body }, admin)
const ussd = (msisdn: string, category: string, extra: Record<string, unknown> = {}) =>
  t.call('POST', '/admin/v1/app-migration/ussd-events', { msisdn, category, ...extra }, admin)
const addPhone = (userId: string) => db().query(`INSERT INTO devices (expo_push_token, user_id, platform, app) VALUES ($1, $2, 'android', 'customer')`, [`ExponentPushToken[${crypto.randomUUID()}]`, userId])
const nudgesOf = (userId: string) => db().query<any>('SELECT * FROM app_nudges WHERE user_id = $1 ORDER BY created_at', [userId])
/** A payment made in the app, through the ledger (and its hooks). */
const payInApp = (kind: string, fromUserId: string, toUserId: string, amountCents: number) =>
  ctx().tx((q) => ctx().ledger.transfer(q, { kind: kind as any, fromUserId, toUserId, amountCents, label: 'test' }))
const setBalance = (userId: string, cents: number) => db().query('UPDATE users SET balance_cents = $2 WHERE id = $1', [userId, cents])

beforeAll(async () => {
  t = await startTestServer({ sms })
  admin = await t.adminLogin()
  palesa = await t.login(N.palesa)
  thabo = await t.login(N.thabo)
  // No control group unless a test asks for one.
  expect((await settings({ params: { holdoutPct: 0 } })).status).toBe(200)
})
afterAll(() => t.close())

describe('pure rules', () => {
  const base: PersonaFeatures = {
    ussdCount: 0, ussdValue: 0, categories: {}, topCategory: null, topBiller: null, typicalAmount: null, appPayments: 0, appValue: 0, cashIns: 0, cashOuts: 0,
    smartphone: false, platform: null, pushToken: false, lastAppUseDays: null, appEvents: 0, kycTier: 1, balance: 0,
  }
  it('scores and bands explainably', () => {
    const low = scorePersona({ ...base, ussdCount: 2, cashIns: 3, cashOuts: 2 }, P)
    expect(low.band).toBe('low')
    expect(low.reasons.some((r) => r.feature === 'mig_cash' && r.points === -10)).toBe(true)
    const high = scorePersona({ ...base, smartphone: true, platform: 'android', lastAppUseDays: 2, appEvents: 25, appPayments: 1, ussdCount: 12, ussdValue: 2500, kycTier: 2 }, P)
    expect(high.score).toBe(100)
    expect(high.band).toBe('high')
    const medium = scorePersona({ ...base, smartphone: true, ussdCount: 3 }, P)
    expect(medium).toMatchObject({ score: 40, band: 'medium' })
  })
  it('quiet hours, holdout and categories', () => {
    expect(inQuietHours(Date.UTC(2026, 11, 23, 19), P)).toBe(true) // 21:00 in Lesotho
    expect(inQuietHours(Date.UTC(2026, 11, 23, 8), P)).toBe(false) // 10:00
    expect(inHoldout('anyone', 0)).toBe(false)
    expect(inHoldout('anyone', 100)).toBe(true)
    expect(inHoldout('same-user', 50)).toBe(inHoldout('same-user', 50))
    expect(categoryOf('qr')).toBe('merchant')
    expect(categoryOf('service')).toBe('airtime')
    expect(categoryOf('loyalty')).toBeNull()
  })
})

describe('persona, trigger, banner and reward', () => {
  let lec: string
  it('USSD use builds the persona and sends the next best action as a Home banner', async () => {
    await addPhone(palesa.user.id)
    await setBalance(palesa.user.id, 100_000)
    const r = await ussd(N.palesa, 'bill', { biller: 'LEC', amount: 200 })
    expect(r.body).toEqual({ recorded: 1, nudges: 1 })
    const detail = (await t.call('GET', `/admin/v1/app-migration/customers/${palesa.user.id}`, undefined, admin)).body
    expect(detail.persona.features).toMatchObject({ ussdCount: 1, topCategory: 'bill', topBiller: 'LEC', typicalAmount: 200, smartphone: true, lastAppUseDays: 0 })
    expect(detail.persona.band).toBe('medium')
    const [n] = detail.nudges
    expect(n).toMatchObject({ channel: 'inapp', stage: 'offer', trigger: 'ussd', category: 'bill', status: 'open', shadow: false, campaign: { id: 'amc-bills' } })
    expect(n.title).toBe('Pay LEC M200 in the EcoCash App')
    expect(n.body).toContain('get 5% cashback (up to M10)')
    // The banner comes first on Home and opens the LEC screen.
    const home = (await t.call('GET', '/v1/home', undefined, palesa.token)).body
    expect(home.offers[0]).toMatchObject({ id: `nudge:${n.id}`, target: 'lec' })
    // Logged with its reasons in AI governance.
    const decisions = (await t.call('GET', '/admin/v1/ai/decisions?model=app_migration', undefined, admin)).body
    expect(decisions.items[0].reasons.some((x: any) => x.feature === 'mig_action')).toBe(true)
    expect((await t.call('POST', `/v1/app-migration/nudges/${n.id}/opened`, {}, palesa.token)).status).toBe(200)
  })

  it('paying in the app pays the reward once and the app can show it', async () => {
    lec = (await db().query<{ id: string }>(`SELECT id FROM users WHERE id <> $1 AND role <> 'customer' ORDER BY (biller = 'lec') DESC NULLS LAST LIMIT 1`, [palesa.user.id]))[0].id
    const before = Number((await userRow(N.palesa)).balance_cents)
    const first = await payInApp('bill', palesa.user.id, lec, 20_000)
    const after = Number((await userRow(N.palesa)).balance_cents)
    expect(after).toBe(before - 20_000 + 1_000) // 5% of M200 = M10 back
    const note = (await t.call('GET', `/v1/app-migration/reward?tx=${first.tx.id}`, undefined, palesa.token)).body
    expect(note.reward).toMatchObject({ offer: 'cashback', amount: 10, label: 'M10 cashback', status: 'paid' })
    await payInApp('bill', palesa.user.id, lec, 20_000)
    const rewards = await db().query<any>('SELECT * FROM app_rewards WHERE user_id = $1', [palesa.user.id])
    expect(rewards).toHaveLength(1)
    expect(Number((await userRow(N.palesa)).balance_cents)).toBe(after - 20_000)
    const [n] = await nudgesOf(palesa.user.id)
    expect(n.status).toBe('converted')
    expect((await t.call('GET', '/v1/home', undefined, palesa.token)).body.offers.some((o: any) => o.id.startsWith('nudge:'))).toBe(false)
  })

  it('cool-down, then the weekly cap', async () => {
    const u = await userRow(N.palesa)
    expect(await evaluateCustomer(ctx(), u, 'ussd')).toEqual({ skipped: 'cooldown' })
    const later = await evaluateCustomer(ctx(), u, 'ussd', Date.now() + 49 * HOUR)
    expect(later.nudgeId).toBeTruthy()
    // Two nudges this week (the most allowed): nothing more, even after the cool-down.
    await db().query(`UPDATE app_nudges SET status = 'expired' WHERE user_id = $1`, [u.id])
    expect(await evaluateCustomer(ctx(), u, 'ussd', Date.now() + 98 * HOUR)).toEqual({ skipped: 'week_limit' })
  })
})

describe('channel choice', () => {
  it('a USSD-only customer gets SMS (with the link) when they allow offers, never in quiet hours; then a reminder', async () => {
    const lerato = await userRow(N.lerato)
    await db().query('DELETE FROM sessions WHERE user_id = $1', [lerato.id])
    await db().query('DELETE FROM devices WHERE user_id = $1', [lerato.id])
    await db().query('DELETE FROM bound_devices WHERE user_id = $1', [lerato.id])
    await db().query(`INSERT INTO notification_prefs (user_id, channel, category, enabled) VALUES ($1, 'sms', 'news', true) ON CONFLICT DO NOTHING`, [lerato.id])
    for (let i = 0; i < 5; i++) {
      await db().query(`INSERT INTO transactions (id, reference, kind, amount_cents, from_user_id, to_user_id) VALUES ($1, $2, 'send', 50000, $3, $4)`, [
        crypto.randomUUID(), `AMT-${crypto.randomUUID().slice(0, 10)}`, lerato.id, thabo.user.id,
      ])
    }
    const past = new Date(Date.now() - 3 * 24 * HOUR).toISOString()
    await recordUssdEvents(ctx(), Array.from({ length: 10 }, () => ({ msisdn: N.lerato, category: 'send' as const, amount: 100, at: past })), 'portal')
    const night = Date.UTC(2026, 11, 23, 19) // 21:00 in Lesotho
    expect(await evaluateCustomer(ctx(), lerato, 'money_in', night)).toEqual({ skipped: 'no_channel' })
    const noon = Date.now() - ((new Date().getUTCHours() + 2) % 24 - 12) * HOUR
    sms.sent.length = 0
    const r = await evaluateCustomer(ctx(), lerato, 'money_in', noon)
    expect(r.nudgeId).toBeTruthy()
    await ctx().notifier.idle()
    const [n] = await nudgesOf(lerato.id)
    expect(n).toMatchObject({ channel: 'sms', category: 'send', trigger: 'money_in' })
    const text = sms.sent.find((s) => s.to === N.lerato)?.text ?? ''
    expect(text).toContain('Send money in the EcoCash App and get M2 cashback')
    expect(text).toContain(`https://ecocash.test/m/${n.code}`)
    // The link page records the open.
    const page = await t.server.app.inject({ method: 'GET', url: `/m/${n.code}` })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('moqoqo://send')
    expect((await nudgesOf(lerato.id))[0].opened_at).not.toBeNull()
    // No action: a reminder with the same offer after the reminder time.
    const again = await evaluateCustomer(ctx(), lerato, 'money_in', noon + 73 * HOUR)
    expect(again.nudgeId).toBeTruthy()
    const list = await nudgesOf(lerato.id)
    expect(list.map((x: any) => [x.stage, x.status])).toEqual([['offer', 'replaced'], ['reminder', 'open']])
    expect(list[1].campaign_id).toBe('amc-send')
  })
})

describe('budgets, holdout and shadow', () => {
  it('a reward over the campaign budget is not paid', async () => {
    await addPhone(thabo.user.id)
    await setBalance(thabo.user.id, 100_000)
    await db().query(`UPDATE app_campaigns SET spent_cents = budget_cents - 100 WHERE id = 'amc-send'`)
    expect((await ussd(N.thabo, 'send', { amount: 150 })).body.nudges).toBe(1)
    const before = Number((await userRow(N.thabo)).balance_cents)
    await payInApp('send', thabo.user.id, palesa.user.id, 10_000)
    const [rw] = await db().query<any>('SELECT * FROM app_rewards WHERE user_id = $1', [thabo.user.id])
    expect(rw).toMatchObject({ status: 'no_budget' })
    expect(Number(rw.amount_cents)).toBe(0)
    expect(Number((await userRow(N.thabo)).balance_cents)).toBe(before - 10_000)
  })

  it('the holdout group is never nudged', async () => {
    const mme = await t.login(N.mme)
    await addPhone(mme.user.id)
    expect((await settings({ params: { holdoutPct: 100 } })).status).toBe(200)
    const r = await ussd(N.mme, 'airtime', { amount: 20 })
    expect(r.body).toEqual({ recorded: 1, nudges: 0 })
    expect(await nudgesOf(mme.user.id)).toHaveLength(0)
    const persona = (await t.call('GET', `/admin/v1/app-migration/customers/${mme.user.id}`, undefined, admin)).body.persona
    expect(persona.holdout).toBe(true)
  })

  it('shadow mode decides and logs, but sends nothing, shows no banner and pays no reward', async () => {
    const mme = await userRow(N.mme)
    expect((await settings({ mode: 'shadow', params: { holdoutPct: 0 } })).status).toBe(200)
    expect((await ussd(N.mme, 'airtime', { amount: 20 })).body.nudges).toBe(1)
    const [n] = await nudgesOf(mme.id)
    expect(n.shadow).toBe(true)
    const token = (await t.login(N.mme)).token
    expect((await t.call('GET', '/v1/home', undefined, token)).body.offers.some((o: any) => o.id.startsWith('nudge:'))).toBe(false)
    const [d] = await db().query<any>(`SELECT shadow FROM ai_decisions WHERE model = 'app_migration' AND user_id = $1`, [mme.id])
    expect(d.shadow).toBe(true)
    await setBalance(mme.id, 100_000)
    const svc = (await db().query<{ id: string }>(`SELECT id FROM users WHERE role <> 'customer' LIMIT 1`))[0].id
    await payInApp('service', mme.id, svc, 2_000)
    expect((await nudgesOf(mme.id))[0].converted_at).not.toBeNull()
    expect(await db().query('SELECT 1 FROM app_rewards WHERE user_id = $1', [mme.id])).toHaveLength(0)
    expect((await settings({ mode: 'active' })).status).toBe(200)
  })
})

describe('portal and the USSD feed', () => {
  it('settings and campaign changes are audited; the summary adds up', async () => {
    const list = (await t.call('GET', '/admin/v1/app-migration/campaigns', undefined, admin)).body
    const bills = list.find((c: any) => c.id === 'amc-bills')
    expect(bills).toMatchObject({ spent: 10, conversions: 1 })
    const { id: _id, spent: _s, nudges: _n, conversions: _c, ...body } = bills
    expect((await t.call('PUT', '/admin/v1/app-migration/campaigns/amc-bills', { ...body, budget: 9000 }, admin)).body.budget).toBe(9000)
    const bad = await t.call('POST', '/admin/v1/app-migration/campaigns', { ...body, offer: 'bundle', bundleCode: null, bundleLabel: null }, admin)
    expect(bad.status).toBe(400)
    const audit = (await db().query<{ action: string }>(`SELECT action FROM audit_log WHERE action LIKE 'app_migration.%'`)).map((r) => r.action)
    expect(audit).toEqual(expect.arrayContaining(['app_migration.settings', 'app_migration.campaign.update', 'app_migration.ussd_event']))
    const s = (await t.call('GET', '/admin/v1/app-migration/summary', undefined, admin)).body
    expect(s.customers.ussdUsers).toBeGreaterThanOrEqual(4)
    expect(s.nudges.converted).toBeGreaterThanOrEqual(2)
    expect(s.adoption).toHaveLength(8)
    expect(s.rewards).toMatchObject({ count: 1, spent: 10 })
    const sweep = await t.call('POST', '/admin/v1/app-migration/run', {}, admin)
    expect(sweep.status).toBe(200)
  })

  it('the USSD platform hook needs its secret', async () => {
    const r = await t.call('POST', '/v1/hooks/ussd-events', { events: [{ msisdn: N.palesa, category: 'send', amount: 10 }] })
    expect(r.status).toBe(401)
    const t2 = await startTestServer({}, { ussdEventsToken: 'ussd-secret' })
    try {
      const ok = await t2.server.app.inject({
        method: 'POST', url: '/v1/hooks/ussd-events', headers: { 'x-ussd-token': 'ussd-secret' },
        payload: { events: [{ msisdn: N.palesa, category: 'send', amount: 10, externalId: 'U-1' }, { msisdn: N.palesa, category: 'send', amount: 10, externalId: 'U-1' }] },
      })
      expect(ok.statusCode).toBe(200)
      expect(ok.json().recorded).toBe(1) // the same external id once
    } finally {
      await t2.close()
    }
  })
})
