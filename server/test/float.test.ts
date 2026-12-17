import crypto from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MODEL_DEFAULTS } from '../src/services/ai'
import { dayMultiplier, forecastFloat, lesothoHolidays, runFloatSweep, type FloatParams } from '../src/services/float'
import { N, startTestServer, type TestServer } from './helpers'

// Float Optimizer: agents' float forecast from their own history, alerts (shortfall, idle, morning target, once a
// day each), shadow mode, suggestions across an owner's linked agents, and audited settings.

const HOUR = 3_600_000
const WEEK = 168 * HOUR
const P = MODEL_DEFAULTS.float_optimizer.params as unknown as FloatParams

let t: TestServer
let agent: { token: string; user: any }
let lerato: { token: string; user: any }
let admin: string

const db = () => t.server.ctx.db
/** Past cash-ins by the agent (money out of their float) at the same hours of the week as the next `hours`. */
async function seedBusyHours(userId: string, toId: string, { weeks = 4, hours = 6, amountCents = 30000, now = Date.now() } = {}) {
  for (let k = 1; k <= weeks; k++) {
    for (let h = 0; h < hours; h++) {
      await db().query(`INSERT INTO transactions (id, reference, kind, amount_cents, from_user_id, to_user_id, created_at) VALUES ($1, $2, 'cashin', $3, $4, $5, $6)`, [
        crypto.randomUUID(), `FLT-${crypto.randomUUID().slice(0, 12)}`, amountCents, userId, toId, new Date(now - k * WEEK + h * HOUR + 60_000),
      ])
    }
  }
}
const setBalance = (userId: string, cents: number) => db().query('UPDATE users SET balance_cents = $2 WHERE id = $1', [userId, cents])

beforeAll(async () => {
  t = await startTestServer()
  agent = await t.login(N.agent, 'business')
  lerato = await t.login(N.lerato)
  admin = await t.adminLogin()
})
afterAll(() => t.close())

describe('forecast (pure)', () => {
  // Wednesday 23 Dec 10:30 in Lesotho: not a payday or holiday, nor are the 3 weeks before it.
  const now = Date.UTC(2026, 11, 23, 8, 30)
  it('Lesotho calendar: paydays and holidays, Easter included', () => {
    const h = lesothoHolidays(2026)
    expect(h.get('04-03')).toBe('Good Friday')
    expect(h.get('04-06')).toBe('Easter Monday')
    expect(h.get('05-14')).toBe('Ascension Day')
    expect(h.get('03-11')).toBe('Moshoeshoe Day')
    expect(dayMultiplier(Date.UTC(2026, 11, 27, 10), P)).toMatchObject({ payday: true, mult: 1.3 })
    expect(dayMultiplier(Date.UTC(2026, 11, 25, 10), P)).toMatchObject({ payday: true, holiday: 'Christmas Day' })
    expect(dayMultiplier(now, P).mult).toBe(1)
  })

  it('no history: flat line, target is the minimum', () => {
    const f = forecastFloat({ history: [], balanceCents: 100_000, minFloatCents: 50_000, now, params: P })
    expect(f.hours).toHaveLength(24)
    expect(f.hours.every((x) => x.balance === 100_000)).toBe(true)
    expect(f).toMatchObject({ risk: 'no_history', target: 50_000, idle: 0, hoursToMin: null, weeksOfHistory: 0 })
  })

  it('learns the hour-of-week pattern and finds the shortfall', () => {
    // Every week, M300 goes out in each of the 6 hours from now.
    const history = [1, 2, 3].flatMap((k) => Array.from({ length: 6 }, (_, h) => ({ at: now - k * WEEK + h * HOUR, net: -30_000 })))
    const f = forecastFloat({ history, balanceCents: 100_000, minFloatCents: 50_000, now, params: P })
    expect(f.weeksOfHistory).toBe(3)
    expect(f.hours[1].net).toBe(-30_000)
    expect(f.hours[0].net).toBe(-15_000) // half of this hour is left
    expect(f.hoursToMin).toBe(3)
    expect(f.risk).toBe('at_risk')
    // Largest drop: 0.5 + 5 hours × M300 = M1,650; target = M500 + M1,650 × 120%.
    expect(f.target).toBe(50_000 + Math.round(165_000 * 1.2))
    expect(f.topUp).toBe(f.target - 100_000)
    expect(f.factors.map((x) => x.label)).toEqual(expect.arrayContaining(['History', 'Busiest hour ahead', 'Target']))
  })

  it('a quiet agent with a lot of float has idle capital', () => {
    const history = [1, 2].map((k) => ({ at: now - k * WEEK + HOUR, net: -1_000 }))
    const f = forecastFloat({ history, balanceCents: 5_000_000, minFloatCents: 50_000, now, params: P })
    expect(f.risk).toBe('idle')
    expect(f.idle).toBe(5_000_000 - Math.round(f.target * 2.5))
  })

  it('payday multiplies the expected flow', () => {
    const payday = Date.UTC(2026, 11, 28, 8, 0) // Monday 28 Dec, 10:00
    const history = [1, 2].map((k) => ({ at: payday - k * WEEK + HOUR, net: -10_000 })) // weeks before: 14 and 21 Dec, no payday
    const f = forecastFloat({ history, balanceCents: 1_000_000, minFloatCents: 0, now: payday, params: P })
    expect(f.hours[1].net).toBe(-13_000)
    expect(f.factors.some((x) => x.label === 'Payday')).toBe(true)
  })
})

describe('agent and sweep', () => {
  beforeEach(async () => {
    await db().query('DELETE FROM float_alerts')
  })

  it('the agent sees a forecast; customers cannot', async () => {
    const r = await t.call('GET', '/v1/agent/float', undefined, agent.token)
    expect(r.status).toBe(200)
    expect(r.body.enabled).toBe(true)
    expect(r.body.forecast.hours).toHaveLength(24)
    expect(r.body.forecast.factors.length).toBeGreaterThan(0)
    expect((await t.call('GET', '/v1/agent/float', undefined, lerato.token)).status).toBe(403)
  })

  it('raises a shortfall alert once a day, in the inbox and by SMS, logged with its reasons', async () => {
    await seedBusyHours(agent.user.id, lerato.user.id)
    await setBalance(agent.user.id, 100_000)
    const first = await runFloatSweep(t.server.ctx)
    expect(first.alerts).toBeGreaterThanOrEqual(1)
    await t.server.ctx.notifier.idle()
    const r = (await t.call('GET', '/v1/agent/float', undefined, agent.token)).body
    expect(['critical', 'at_risk']).toContain(r.forecast.risk)
    const shortfall = r.alerts.find((a: any) => a.kind === 'shortfall')
    expect(shortfall).toMatchObject({ title: 'Float running low', shadow: false })
    expect(shortfall.channels).toEqual(expect.arrayContaining(['inbox', 'sms']))
    const [sms] = await db().query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND channel = 'sms' AND title = 'Float running low'`, [agent.user.id])
    expect(sms.n).toBe(1)
    // Same day: nothing new.
    const again = await runFloatSweep(t.server.ctx)
    const [{ n }] = await db().query<{ n: number }>(`SELECT count(*)::int AS n FROM float_alerts WHERE user_id = $1 AND kind = 'shortfall'`, [agent.user.id])
    expect(n).toBe(1)
    expect(again.alerts).toBe(0)
    const log = (await t.call('GET', '/admin/v1/ai/decisions?model=float_optimizer', undefined, admin)).body.items
    expect(log.some((d: any) => d.outcome === 'flag' && d.reasons[0].feature === 'float_shortfall')).toBe(true)
    // The agent acknowledges it.
    const ack = await t.call('POST', `/v1/agent/float/alerts/${shortfall.id}/ack`, {}, agent.token)
    expect(ack.body.acknowledgedAt).toBeTruthy()
  })

  it('idle capital raises an idle alert', async () => {
    await setBalance(agent.user.id, 100_000_000)
    await runFloatSweep(t.server.ctx)
    const r = (await t.call('GET', '/v1/agent/float', undefined, agent.token)).body
    expect(r.forecast.risk).toBe('idle')
    expect(r.alerts.some((a: any) => a.kind === 'idle')).toBe(true)
  })

  it('shadow: computes and stores, notifies nobody', async () => {
    const put = await t.call('PUT', '/admin/v1/float/settings', { mode: 'shadow', params: {}, note: 'Trial run first' }, admin)
    expect(put.status).toBe(200)
    await setBalance(agent.user.id, 100_000)
    const before = await db().query<{ n: number }>('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1', [agent.user.id])
    await runFloatSweep(t.server.ctx)
    await t.server.ctx.notifier.idle()
    const rows = await db().query<{ shadow: boolean; channels: string[] }>(`SELECT shadow, channels FROM float_alerts WHERE user_id = $1`, [agent.user.id])
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.shadow && r.channels.length === 0)).toBe(true)
    const after = await db().query<{ n: number }>('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1', [agent.user.id])
    expect(after[0].n).toBe(before[0].n)
    // The agent doesn't see shadow alerts.
    expect((await t.call('GET', '/v1/agent/float', undefined, agent.token)).body.alerts).toEqual([])
    await t.call('PUT', '/admin/v1/float/settings', { mode: 'active', params: {}, note: 'Back on' }, admin)
  })

  it('suggests moving idle float from a sibling agent of the same owner', async () => {
    const other = await t.call('POST', '/admin/v1/users', { msisdn: '+26662777009', name: 'Neo', role: 'agent', pin: '5815', businessName: 'Neo Agency' }, admin)
    expect(other.status).toBe(201)
    await db().query('INSERT INTO business_links (owner_id, business_id) VALUES ($1, $2), ($1, $3)', [lerato.user.id, agent.user.id, other.body.id])
    await setBalance(agent.user.id, 100_000)
    await setBalance(other.body.id, 50_000_000)
    // Neo has a little history, so the idle sum is known.
    await db().query(`INSERT INTO transactions (id, reference, kind, amount_cents, from_user_id, to_user_id, created_at) VALUES ($1, 'FLT-NEO', 'cashin', 1000, $2, $3, $4)`, [
      crypto.randomUUID(), other.body.id, lerato.user.id, new Date(Date.now() - WEEK + HOUR),
    ])
    const r = (await t.call('GET', '/v1/agent/float', undefined, agent.token)).body
    const move = r.recommendations.find((x: any) => x.kind === 'move_in')
    expect(move).toMatchObject({ fromCode: other.body.code, toCode: agent.user.code })
    expect(move.amount).toBeCloseTo(r.forecast.topUp, 2)
    const neo = await t.login('+26662777009', 'business', '5815')
    const theirs = (await t.call('GET', '/v1/agent/float', undefined, neo.token)).body
    expect(theirs.recommendations.some((x: any) => x.kind === 'move_out' && x.toCode === agent.user.code)).toBe(true)
  })
})

describe('portal', () => {
  it('summary, list with risk filter and agent detail', async () => {
    const s = (await t.call('GET', '/admin/v1/float/summary', undefined, admin)).body
    expect(s.agents).toBeGreaterThanOrEqual(2)
    expect(Object.keys(s.byRisk).sort()).toEqual(['at_risk', 'critical', 'healthy', 'idle', 'no_history'])
    expect(s.byArea.length).toBeGreaterThan(0)
    const list = (await t.call('GET', '/admin/v1/float/agents', undefined, admin)).body
    expect(list.items.length).toBe(list.total)
    expect(list.counts['risk:all']).toBe(list.total)
    const idle = (await t.call('GET', '/admin/v1/float/agents?risk=idle', undefined, admin)).body
    expect(idle.items.every((x: any) => x.risk === 'idle')).toBe(true)
    const d = (await t.call('GET', `/admin/v1/float/agents/${agent.user.id}`, undefined, admin)).body
    expect(d.agent.code).toBe(agent.user.code)
    expect(d.forecast.hours).toHaveLength(24)
  })

  it('settings and per-agent overrides are validated and audited', async () => {
    expect((await t.call('PUT', '/admin/v1/float/settings', { mode: 'active', params: { safetyBufferPct: 50 }, note: 'too low' }, admin)).status).toBe(400)
    const ok = await t.call('PUT', '/admin/v1/float/settings', { mode: 'active', params: { minFloat: 800 }, note: 'ETL minimum' }, admin)
    expect(ok.body.params.minFloat).toBe(800)
    const o = await t.call('PUT', `/admin/v1/float/agents/${agent.user.id}`, { minFloat: 2000, alertsEnabled: false }, admin)
    expect(o.body.settings).toEqual({ minFloat: 2000, alertsEnabled: false })
    expect(o.body.forecast.minFloat).toBe(2000)
    const actions = (await db().query<{ action: string }>('SELECT action FROM audit_log')).map((a) => a.action)
    expect(actions).toEqual(expect.arrayContaining(['float.settings', 'float.agent']))
    // Alerts off for this agent: stored, not sent.
    await db().query('DELETE FROM float_alerts')
    await setBalance(agent.user.id, 10_000)
    await runFloatSweep(t.server.ctx)
    const rows = await db().query<{ channels: string[] }>(`SELECT channels FROM float_alerts WHERE user_id = $1 AND kind = 'shortfall'`, [agent.user.id])
    expect(rows).toHaveLength(1)
    expect(rows[0].channels).toEqual([])
  })
})
