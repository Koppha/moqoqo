// Float Optimizer: forecasts each agent's e-float from their own history and warns before it runs out or sits idle.
//
// The forecast is deliberately simple and explainable: for every hour of the week (Monday 08:00, …) it takes the
// agent's net flow (money in − money out, top-ups of float left out) in each of the last N weeks, removes the payday
// and public-holiday multipliers those hours had, and smooths the weeks exponentially (the latest weighs most). The
// next hours are that pattern times today's multipliers. From the projected balance it gets when the agent reaches
// the minimum (or zero), the day's target (minimum + the largest expected drop × a safety buffer) and idle capital.
//
// Alerts and suggestions only: nothing here moves money. Thresholds and the mode (off / shadow / active) are in AI
// governance ("float_optimizer"); every alert is in the decision log with its reasons.
import type {
  AgentFloat, FloatAgentDetail, FloatAgentRow, FloatAlert, FloatAlertKind, FloatFactor, FloatForecast, FloatRecommendation,
  FloatRisk, FloatSettings, FloatSummary, Page,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { notFound } from '../errors'
import { facetCounts } from '../http'
import { newId } from '../lib/crypto'
import { formatM, fromCents } from '../lib/money'
import { iso, isoOrNull } from '../lib/time'
import { getModel, logDecision, setModel } from './ai'
import { postToInbox } from './inbox'
import type { UserRow } from './users'

const HOUR = 3_600_000
const WEEK = 168 * HOUR
const OFFSET = 2 * HOUR // Lesotho: UTC+2, no daylight saving

/** AI governance parameters (defaults in MODEL_DEFAULTS.float_optimizer; labels in AI_MODEL_INFO). */
export interface FloatParams {
  historyWeeks: number; smoothingPct: number; horizonHours: number; minFloat: number; safetyBufferPct: number; idleFactorPct: number
  idleMinAmount: number; shortfallHours: number; paydayUpliftPct: number; holidayUpliftPct: number; targetHour: number; sweepMinutes: number
}

/** Lesotho time fields of an instant. */
const local = (ms: number) => {
  const d = new Date(ms + OFFSET)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay(), hour: d.getUTCHours(), date: d.toISOString().slice(0, 10) }
}
export const maseruDate = (ms: number) => local(ms).date

// ---------- calendar ----------

const FIXED_HOLIDAYS: Record<string, string> = {
  '01-01': "New Year's Day", '03-11': 'Moshoeshoe Day', '05-01': "Workers' Day", '05-25': 'Africa Day',
  '07-17': "King Letsie III's Birthday", '10-04': 'Independence Day', '12-25': 'Christmas Day', '12-26': 'Boxing Day',
}
/** Easter Sunday (Gregorian, anonymous algorithm) as month and day. */
function easter(y: number): { m: number; d: number } {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  return { m: month, d: ((h + l - 7 * m + 114) % 31) + 1 }
}
const holidayCache = new Map<number, Map<string, string>>()
/** Lesotho public holidays of a year, 'MM-DD' → name (Good Friday, Easter Monday and Ascension move with Easter). */
export function lesothoHolidays(y: number): Map<string, string> {
  const hit = holidayCache.get(y)
  if (hit) return hit
  const out = new Map(Object.entries(FIXED_HOLIDAYS))
  const e = easter(y)
  const sunday = Date.UTC(y, e.m - 1, e.d)
  const mmdd = (ms: number) => new Date(ms).toISOString().slice(5, 10)
  out.set(mmdd(sunday - 2 * 86_400_000), 'Good Friday')
  out.set(mmdd(sunday + 86_400_000), 'Easter Monday')
  out.set(mmdd(sunday + 39 * 86_400_000), 'Ascension Day')
  holidayCache.set(y, out)
  return out
}
/** The multiplier an hour gets: month-end paydays (25th–1st) and public holidays, as set in AI governance. */
export function dayMultiplier(ms: number, p: Pick<FloatParams, 'paydayUpliftPct' | 'holidayUpliftPct'>) {
  const t = local(ms)
  const payday = t.d >= 25 || t.d === 1
  const holiday = lesothoHolidays(t.y).get(`${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`) ?? null
  const mult = (payday ? p.paydayUpliftPct / 100 : 1) * (holiday ? p.holidayUpliftPct / 100 : 1)
  return { mult, payday, holiday }
}

// ---------- the forecast (pure: same input, same answer) ----------

export interface FlowPoint { at: number; net: number }
export interface ForecastInput { history: FlowPoint[]; balanceCents: number; minFloatCents: number; now: number; params: FloatParams }
export interface ForecastResult {
  balance: number; minFloat: number; target: number; topUp: number; idle: number
  hoursToMin: number | null; hoursToEmpty: number | null; risk: FloatRisk
  hours: { at: number; hour: number; net: number; balance: number }[]
  factors: FloatFactor[]; weeksOfHistory: number; payments: number
}

const signed = (cents: number) => `${cents < 0 ? '−' : '+'}${formatM(Math.abs(cents))}`
const hh = (hour: number) => `${String(hour).padStart(2, '0')}:00`
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export function forecastFloat({ history, balanceCents, minFloatCents, now, params: p }: ForecastInput): ForecastResult {
  const hourStart = Math.floor(now / HOUR) * HOUR
  const weeks = Math.max(1, Math.round(p.historyWeeks))
  const windowStart = hourStart - weeks * WEEK
  // Whole weeks ending at the start of this hour: each holds every hour of the week exactly once.
  const points = history.filter((x) => x.at >= windowStart && x.at < hourStart)
  const horizon = Math.max(1, Math.round(p.horizonHours))
  const alpha = Math.min(0.95, Math.max(0.05, p.smoothingPct / 100))

  // Weeks the agent has history for (zeros count once they have started).
  const first = points.reduce((m, x) => Math.min(m, x.at), Infinity)
  const covered = points.length ? Math.min(weeks, Math.max(1, Math.ceil((hourStart - first) / WEEK))) : 0

  const sums: number[][] = Array.from({ length: covered }, () => new Array(168).fill(0))
  for (const x of points) {
    const k = Math.min(covered - 1, Math.floor((hourStart - x.at - 1) / WEEK))
    const t = local(x.at)
    sums[k][t.dow * 24 + t.hour] += x.net / dayMultiplier(x.at, p).mult
  }
  const weights = Array.from({ length: covered }, (_, k) => alpha * (1 - alpha) ** k)
  const wsum = weights.reduce((a, b) => a + b, 0)
  const profile = new Array(168).fill(0).map((_, slot) => (covered ? sums.reduce((s, week, k) => s + week[slot] * weights[k], 0) / wsum : 0))

  const hours: ForecastResult['hours'] = []
  let bal = balanceCents
  let lowest = 0
  let cum = 0
  let paydaySeen = false
  const holidays = new Set<string>()
  const frac = (hourStart + HOUR - now) / HOUR
  for (let h = 0; h < horizon; h++) {
    const at = hourStart + h * HOUR
    const t = local(at)
    const m = dayMultiplier(at, p)
    if (m.payday) paydaySeen = true
    if (m.holiday) holidays.add(m.holiday)
    const net = Math.round(profile[t.dow * 24 + t.hour] * m.mult * (h === 0 ? frac : 1))
    bal += net
    cum += net
    lowest = Math.min(lowest, cum)
    hours.push({ at, hour: t.hour, net, balance: bal })
  }
  const firstBelow = (limit: number, strict: boolean) => {
    if (strict ? balanceCents < limit : balanceCents <= limit) return 0
    const i = hours.findIndex((x) => (strict ? x.balance < limit : x.balance <= limit))
    return i < 0 ? null : i + 1
  }
  const hoursToMin = firstBelow(minFloatCents, true)
  const hoursToEmpty = firstBelow(0, false)
  const drop = -lowest
  const target = minFloatCents + Math.round((drop * p.safetyBufferPct) / 100)
  const topUp = Math.max(0, target - balanceCents)
  const idle = covered ? Math.max(0, balanceCents - Math.round((target * p.idleFactorPct) / 100)) : 0

  let risk: FloatRisk
  if (balanceCents < minFloatCents || (hoursToEmpty !== null && hoursToEmpty <= 2)) risk = 'critical'
  else if (hoursToMin !== null && hoursToMin <= p.shortfallHours) risk = 'at_risk'
  else if (!covered) risk = 'no_history'
  else if (idle > 0 && idle >= p.idleMinAmount * 100) risk = 'idle'
  else risk = 'healthy'

  const factors: FloatFactor[] = []
  factors.push(covered
    ? { label: 'History', detail: `${points.length} payment${points.length === 1 ? '' : 's'} over ${covered} week${covered === 1 ? '' : 's'}; the latest week weighs ${Math.round(alpha * 100)}%.` }
    : { label: 'History', detail: 'No payments in the period yet, so there is no pattern to forecast from: the target is the minimum float.' })
  if (covered) {
    const busiest = hours.reduce((a, b) => (b.net < a.net ? b : a), hours[0])
    if (busiest && busiest.net < 0) factors.push({ label: 'Busiest hour ahead', detail: `${DAYS[local(busiest.at).dow]} ${hh(busiest.hour)}: about ${formatM(-busiest.net)} goes out in cash-ins.` })
    factors.push({ label: `Next ${horizon} hours`, detail: `Expected change ${signed(cum)}; lowest point ${formatM(balanceCents + lowest)}.` })
  }
  if (paydaySeen) factors.push({ label: 'Payday', detail: `Month-end paydays (25th to the 1st): flows × ${(p.paydayUpliftPct / 100).toFixed(2)}.` })
  for (const name of holidays) factors.push({ label: 'Public holiday', detail: `${name}: flows × ${(p.holidayUpliftPct / 100).toFixed(2)}.` })
  factors.push({ label: 'Target', detail: `Minimum ${formatM(minFloatCents)} + largest expected drop ${formatM(drop)} × ${p.safetyBufferPct}% = ${formatM(target)}.` })
  if (idle > 0) factors.push({ label: 'Idle', detail: `Above ${formatM(Math.round((target * p.idleFactorPct) / 100))} (target × ${p.idleFactorPct}%) the float isn't likely to be needed.` })

  return { balance: balanceCents, minFloat: minFloatCents, target, topUp, idle, hoursToMin, hoursToEmpty, risk, hours, factors, weeksOfHistory: covered, payments: points.length }
}

// ---------- per agent ----------

export async function getFloatParams(q: Queryable) {
  const m = await getModel(q, 'float_optimizer')
  return { mode: m.mode, version: m.version, params: m.params as unknown as FloatParams }
}

interface AgentSettingsRow { min_float_cents: string | null; alerts_enabled: boolean }
async function agentSettings(q: Queryable, userId: string) {
  const [r] = await q.query<AgentSettingsRow>('SELECT min_float_cents, alerts_enabled FROM float_agent_settings WHERE user_id = $1', [userId])
  return { minFloatCents: r?.min_float_cents == null ? null : Number(r.min_float_cents), alertsEnabled: r?.alerts_enabled ?? true }
}

/** The agent's flows: money in (cash-outs) +, money out (cash-ins) −. Float top-ups are left out: they're supply, not demand. */
async function flows(q: Queryable, userId: string, since: Date): Promise<FlowPoint[]> {
  const rows = await q.query<{ created_at: Date; net: string }>(
    `SELECT created_at, CASE WHEN to_user_id = $1 THEN amount_cents ELSE -amount_cents END AS net
     FROM transactions
     WHERE (from_user_id = $1 OR to_user_id = $1) AND from_user_id IS DISTINCT FROM to_user_id AND kind <> 'float' AND created_at >= $2`,
    [userId, since],
  )
  return rows.map((r) => ({ at: new Date(r.created_at).getTime(), net: Number(r.net) }))
}

export async function forecastFor(q: Queryable, agent: Pick<UserRow, 'id'>, params: FloatParams, now = Date.now()): Promise<ForecastResult> {
  const settings = await agentSettings(q, agent.id)
  const [u] = await q.query<{ balance_cents: string }>('SELECT balance_cents FROM users WHERE id = $1', [agent.id])
  const history = await flows(q, agent.id, new Date(Math.floor(now / HOUR) * HOUR - params.historyWeeks * WEEK))
  return forecastFloat({ history, balanceCents: Number(u?.balance_cents ?? 0), minFloatCents: settings.minFloatCents ?? params.minFloat * 100, now, params })
}

async function saveSnapshot(q: Queryable, userId: string, f: ForecastResult, now: number) {
  await q.query(
    `INSERT INTO float_forecasts (user_id, computed_at, balance_cents, target_cents, idle_cents, topup_cents, hours_to_min, hours_to_empty, risk, forecast)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id) DO UPDATE SET computed_at = EXCLUDED.computed_at, balance_cents = EXCLUDED.balance_cents, target_cents = EXCLUDED.target_cents,
       idle_cents = EXCLUDED.idle_cents, topup_cents = EXCLUDED.topup_cents, hours_to_min = EXCLUDED.hours_to_min, hours_to_empty = EXCLUDED.hours_to_empty,
       risk = EXCLUDED.risk, forecast = EXCLUDED.forecast`,
    [userId, new Date(now), f.balance, f.target, f.idle, f.topUp, f.hoursToMin, f.hoursToEmpty, f.risk, JSON.stringify({ factors: f.factors, weeks: f.weeksOfHistory })],
  )
}

const toForecast = (f: ForecastResult, now: number): FloatForecast => ({
  computedAt: new Date(now).toISOString(),
  balance: fromCents(f.balance),
  minFloat: fromCents(f.minFloat),
  target: fromCents(f.target),
  topUp: fromCents(f.topUp),
  idle: fromCents(f.idle),
  hoursToMin: f.hoursToMin,
  hoursToEmpty: f.hoursToEmpty,
  risk: f.risk,
  hours: f.hours.map((x) => ({ at: new Date(x.at).toISOString(), hour: x.hour, net: fromCents(x.net), balance: fromCents(x.balance) })),
  factors: f.factors,
  weeksOfHistory: f.weeksOfHistory,
})

interface AlertRow {
  id: string; kind: FloatAlertKind; severity: FloatAlert['severity']; title: string; body: string; amount_cents: string; shadow: boolean
  channels: string[]; created_at: Date; acknowledged_at: Date | null
}
const toAlert = (r: AlertRow): FloatAlert => ({
  id: r.id, kind: r.kind, severity: r.severity, title: r.title, body: r.body, amount: fromCents(Number(r.amount_cents)), shadow: r.shadow,
  channels: r.channels ?? [], createdAt: iso(r.created_at), acknowledgedAt: isoOrNull(r.acknowledged_at),
})
async function recentAlerts(q: Queryable, userId: string, includeShadow: boolean): Promise<FloatAlert[]> {
  const rows = await q.query<AlertRow>(
    `SELECT * FROM float_alerts WHERE user_id = $1 AND created_at > now() - interval '14 days' AND ($2 OR NOT shadow) ORDER BY created_at DESC LIMIT 30`,
    [userId, includeShadow],
  )
  return rows.map(toAlert)
}

/**
 * Suggestions for one agent. With an owner who links several agents (EcoCash Business › linked businesses): move
 * idle float from a sibling to an agent heading for a shortfall, and the other way round; then the owner's own
 * wallet; then buying float. Amounts never exceed what the giver can spare or the receiver needs.
 */
export async function recommendationsFor(q: Queryable, agent: UserRow, f: ForecastResult, params: FloatParams, now = Date.now()): Promise<FloatRecommendation[]> {
  const out: FloatRecommendation[] = []
  const owners = await q.query<{ id: string; name: string; balance_cents: string }>(
    `SELECT o.id, o.name, o.balance_cents FROM business_links l JOIN users o ON o.id = l.owner_id WHERE l.business_id = $1 AND o.status = 'active'`,
    [agent.id],
  )
  const siblings = owners.length
    ? await q.query<UserRow>(
        `SELECT DISTINCT u.* FROM business_links l JOIN users u ON u.id = l.business_id
         WHERE l.owner_id = ANY($1) AND u.role = 'agent' AND u.id <> $2 AND u.status = 'active' ORDER BY u.code`,
        [owners.map((o) => o.id), agent.id],
      )
    : []
  const others = await Promise.all(siblings.map(async (s) => ({ s, f: await forecastFor(q, s, params, now) })))
  const label = (u: Pick<UserRow, 'code' | 'business_name' | 'name'>) => u.code ?? u.business_name ?? u.name

  let need = f.topUp
  if (need > 0) {
    for (const { s, f: sf } of [...others].sort((a, b) => b.f.idle - a.f.idle)) {
      if (need <= 0 || sf.idle <= 0) continue
      const amount = Math.min(need, sf.idle)
      out.push({
        kind: 'move_in', amount: fromCents(amount), fromCode: s.code, toCode: agent.code,
        title: `Move ${formatM(amount)} from ${label(s)}`,
        detail: `${label(s)} has about ${formatM(sf.idle)} more float than it's likely to need today; this shop needs ${formatM(f.topUp)} to reach its ${formatM(f.target)} target.`,
      })
      need -= amount
    }
    for (const o of owners) {
      const bal = Number(o.balance_cents)
      if (need <= 0 || bal <= 0) continue
      const amount = Math.min(need, bal)
      out.push({ kind: 'top_up_wallet', amount: fromCents(amount), title: `Top up ${formatM(amount)} from ${o.name}'s wallet`, detail: `The owner's EcoCash wallet has ${formatM(bal)}.` })
      need -= amount
    }
    if (need > 0) {
      out.push({
        kind: 'top_up', amount: fromCents(need),
        title: `Buy ${formatM(need)} float`,
        detail: f.hoursToMin !== null ? `Before about ${hh(local(now + f.hoursToMin * HOUR).hour)}, when the float is expected to reach the minimum.` : 'To open today at the target.',
      })
    }
  }
  let spare = f.idle
  if (spare > 0) {
    for (const { s, f: sf } of [...others].sort((a, b) => b.f.topUp - a.f.topUp)) {
      if (spare <= 0 || sf.topUp <= 0) continue
      const amount = Math.min(spare, sf.topUp)
      out.push({
        kind: 'move_out', amount: fromCents(amount), fromCode: agent.code, toCode: s.code,
        title: `Move ${formatM(amount)} to ${label(s)}`,
        detail: `${label(s)} needs ${formatM(sf.topUp)} to reach its target${sf.hoursToMin !== null ? ` and reaches its minimum in about ${sf.hoursToMin} h` : ''}.`,
      })
      spare -= amount
    }
    if (spare > 0) out.push({ kind: 'move_out', amount: fromCents(spare), toCode: null, title: `${formatM(spare)} is idle`, detail: 'More than this shop is likely to need: move it to your bank (Transfer to bank) or to another shop.' })
  }
  return out
}

/** GET /v1/agent/float */
export async function getAgentFloat(ctx: Ctx, me: UserRow, now = Date.now()): Promise<AgentFloat> {
  const { mode, params } = await getFloatParams(ctx.db)
  const f = await forecastFor(ctx.db, me, params, now)
  await saveSnapshot(ctx.db, me.id, f, now)
  return {
    enabled: mode !== 'off',
    forecast: toForecast(f, now),
    alerts: mode === 'active' ? await recentAlerts(ctx.db, me.id, false) : [],
    recommendations: mode === 'off' ? [] : await recommendationsFor(ctx.db, me, f, params, now),
  }
}

export async function acknowledgeAlert(q: Queryable, me: UserRow, id: string): Promise<FloatAlert> {
  const [r] = await q.query<AlertRow>(
    'UPDATE float_alerts SET acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1 AND user_id = $2 RETURNING *',
    [id, me.id],
  )
  if (!r) throw notFound('Alert not found')
  return toAlert(r)
}

// ---------- monitoring sweep ----------

interface Candidate { kind: FloatAlertKind; severity: FloatAlert['severity']; title: string; body: string; amountCents: number; channels: ('sms' | 'email')[] }

function candidates(f: ForecastResult, params: FloatParams, now: number): Candidate[] {
  const out: Candidate[] = []
  if (f.risk === 'critical' || f.risk === 'at_risk') {
    const body = f.balance < f.minFloat
      ? `Your float is ${formatM(f.balance)}, below the ${formatM(f.minFloat)} minimum. Top up about ${formatM(f.topUp)} to keep serving cash-ins.`
      : `At today's pace your float drops below ${formatM(f.minFloat)} in about ${f.hoursToMin} h (around ${hh(local(now + (f.hoursToMin ?? 0) * HOUR).hour)}). Top up about ${formatM(Math.max(f.topUp, f.minFloat - f.hours[f.hours.length - 1].balance))}.`
    out.push({ kind: 'shortfall', severity: f.risk === 'critical' ? 'high' : 'medium', title: 'Float running low', body, amountCents: f.topUp, channels: ['sms', 'email'] })
  }
  if (f.risk === 'idle') {
    out.push({
      kind: 'idle', severity: 'low', title: 'Idle float', amountCents: f.idle, channels: ['email'],
      body: `About ${formatM(f.idle)} of your float is more than you're likely to need (today's target ${formatM(f.target)}). Move it to another of your shops or your bank.`,
    })
  }
  if (local(now).hour >= params.targetHour && f.weeksOfHistory > 0) {
    out.push({
      kind: 'target', severity: 'info', title: "Today's float target", amountCents: f.target, channels: [],
      body: `Aim to have ${formatM(f.target)} float today; you have ${formatM(f.balance)}.${f.topUp > 0 ? ` Top up about ${formatM(f.topUp)}.` : ''}`,
    })
  }
  return out
}

/** One pass over every active agent: refresh the forecast and raise any alert not yet raised today. */
export async function runFloatSweep(ctx: Ctx, now = Date.now()): Promise<{ agents: number; alerts: number }> {
  const { mode, version, params } = await getFloatParams(ctx.db)
  if (mode === 'off') return { agents: 0, alerts: 0 }
  const agents = await ctx.db.query<UserRow>(`SELECT * FROM users WHERE role = 'agent' AND kind = 'person' AND status = 'active' ORDER BY id`)
  const day = maseruDate(now)
  let raised = 0
  for (const agent of agents) {
    const f = await forecastFor(ctx.db, agent, params, now)
    await saveSnapshot(ctx.db, agent.id, f, now)
    const { alertsEnabled } = await agentSettings(ctx.db, agent.id)
    for (const c of candidates(f, params, now)) {
      const shadow = mode === 'shadow'
      const sent = await ctx.tx(async (q, out) => {
        const [row] = await q.query<{ id: string }>(
          `INSERT INTO float_alerts (id, user_id, kind, severity, day, title, body, amount_cents, shadow) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (user_id, kind, day) DO NOTHING RETURNING id`,
          [newId(), agent.id, c.kind, c.severity, day, c.title, c.body, c.amountCents, shadow],
        )
        if (!row) return null
        const decisionId = await logDecision(q, {
          model: 'float_optimizer', version, shadow, userId: agent.id, score: null, outcome: c.kind === 'target' ? 'info' : 'flag',
          reasons: [{ feature: `float_${c.kind}`, points: 0, detail: c.body }, ...f.factors.map((x) => ({ feature: `float_${c.kind}` as const, points: 0, detail: `${x.label}: ${x.detail}` }))],
          summary: `${c.title}: ${c.body}`.slice(0, 280), amountCents: c.amountCents, kind: c.kind,
        })
        await q.query('UPDATE float_alerts SET decision_id = $2 WHERE id = $1', [row.id, decisionId])
        if (shadow || !alertsEnabled) return { id: row.id, notify: false }
        // In the app: the EcoCash Super App inbox (which pushes like any message).
        await postToInbox(q, out, agent.id, `${c.title}\n${c.body}`)
        return { id: row.id, notify: true }
      })
      if (!sent) continue
      raised++
      if (!sent.notify) continue
      const channels = ['inbox']
      if (c.channels.length) {
        const since = new Date()
        await ctx.notifier.send({ userIds: [agent.id], category: 'money', title: c.title, body: c.body, channels: c.channels, data: { url: '/biz-float' } })
        const rows = await ctx.db.query<{ channel: string }>(
          `SELECT DISTINCT channel FROM notifications WHERE user_id = $1 AND title = $2 AND created_at >= $3 AND status IN ('sent', 'mock')`,
          [agent.id, c.title, since],
        )
        channels.push(...rows.map((r) => r.channel))
      }
      await ctx.db.query('UPDATE float_alerts SET channels = $2 WHERE id = $1', [sent.id, JSON.stringify(channels)])
    }
  }
  return { agents: agents.length, alerts: raised }
}

export function createFloatSweeper(ctx: Ctx, tickMs = 60_000) {
  let timer: NodeJS.Timeout | null = null
  let busy = false
  let last = 0
  const sweep = async (force = false) => {
    if (busy) return null
    busy = true
    try {
      const { mode, params } = await getFloatParams(ctx.db)
      if (mode === 'off' || (!force && Date.now() - last < params.sweepMinutes * 60_000)) return null
      last = Date.now()
      return await runFloatSweep(ctx)
    } catch (err) {
      ctx.log.error({ err }, 'float optimizer sweep failed')
      return null
    } finally {
      busy = false
    }
  }
  return {
    sweep,
    start() {
      timer = setInterval(() => void sweep(), tickMs)
      timer.unref()
      void sweep(true)
    },
    stop() {
      if (timer) clearInterval(timer)
    },
  }
}

// ---------- portal ----------

interface SnapshotRow {
  user_id: string; name: string; business_name: string | null; code: string | null; msisdn: string | null; area: string | null
  balance_cents: string; target_cents: string | null; idle_cents: string | null; topup_cents: string | null
  hours_to_min: number | null; hours_to_empty: number | null; risk: FloatRisk | null; computed_at: Date | null
}
const SNAPSHOT_SQL = `
  SELECT u.id AS user_id, u.name, u.business_name, u.code, u.msisdn, u.balance_cents,
         (SELECT trim(split_part(p.address, ',', array_length(string_to_array(p.address, ','), 1))) FROM places p WHERE p.kind = 'agent' AND p.code = u.code LIMIT 1) AS area,
         f.target_cents, f.idle_cents, f.topup_cents, f.hours_to_min, f.hours_to_empty, f.risk, f.computed_at
  FROM users u LEFT JOIN float_forecasts f ON f.user_id = u.id
  WHERE u.role = 'agent' AND u.kind = 'person' AND u.status = 'active'`
const toRow = (r: SnapshotRow): FloatAgentRow => ({
  userId: r.user_id, name: r.name, businessName: r.business_name, code: r.code, msisdn: r.msisdn, area: r.area || null,
  balance: fromCents(Number(r.balance_cents)), target: fromCents(Number(r.target_cents ?? 0)), idle: fromCents(Number(r.idle_cents ?? 0)),
  topUp: fromCents(Number(r.topup_cents ?? 0)), hoursToMin: r.hours_to_min, hoursToEmpty: r.hours_to_empty, risk: r.risk ?? 'no_history',
  computedAt: isoOrNull(r.computed_at),
})

/** Forecasts older than the sweep interval (or missing) are refreshed before the portal shows them. */
async function ensureFresh(ctx: Ctx) {
  const { mode, params } = await getFloatParams(ctx.db)
  if (mode === 'off') return
  const [r] = await ctx.db.query<{ stale: number }>(
    `SELECT count(*)::int AS stale FROM users u LEFT JOIN float_forecasts f ON f.user_id = u.id
     WHERE u.role = 'agent' AND u.kind = 'person' AND u.status = 'active' AND (f.computed_at IS NULL OR f.computed_at < $1)`,
    [new Date(Date.now() - params.sweepMinutes * 60_000)],
  )
  if (!r.stale) return
  const agents = await ctx.db.query<UserRow>(`SELECT * FROM users WHERE role = 'agent' AND kind = 'person' AND status = 'active'`)
  for (const a of agents) await saveSnapshot(ctx.db, a.id, await forecastFor(ctx.db, a, params), Date.now())
}

export async function floatSummary(ctx: Ctx): Promise<FloatSummary> {
  await ensureFresh(ctx)
  const { mode } = await getFloatParams(ctx.db)
  const rows = (await ctx.db.query<SnapshotRow>(SNAPSHOT_SQL)).map(toRow)
  const byRisk: Record<FloatRisk, number> = { critical: 0, at_risk: 0, idle: 0, healthy: 0, no_history: 0 }
  const areas = new Map<string, FloatSummary['byArea'][number]>()
  for (const r of rows) {
    byRisk[r.risk]++
    const name = r.area ?? 'No location on the map'
    const a = areas.get(name) ?? { area: name, agents: 0, float: 0, atRisk: 0, idle: 0 }
    a.agents++
    a.float += r.balance
    if (r.risk === 'critical' || r.risk === 'at_risk') a.atRisk++
    a.idle += r.idle
    areas.set(name, a)
  }
  const alerts = await ctx.db.query<{ kind: FloatAlertKind; n: number }>(
    'SELECT kind, count(*)::int AS n FROM float_alerts WHERE day = $1 AND NOT shadow GROUP BY kind', [maseruDate(Date.now())],
  )
  const sum = (f: (r: FloatAgentRow) => number) => Math.round(rows.reduce((s, r) => s + f(r), 0) * 100) / 100
  return {
    mode,
    agents: rows.length,
    totalFloat: sum((r) => r.balance),
    byRisk,
    idleCapital: sum((r) => r.idle),
    shortfallNeeded: sum((r) => r.topUp),
    alertsToday: { shortfall: 0, idle: 0, target: 0, ...Object.fromEntries(alerts.map((a) => [a.kind, a.n])) },
    byArea: [...areas.values()].map((a) => ({ ...a, float: Math.round(a.float * 100) / 100, idle: Math.round(a.idle * 100) / 100 })).sort((a, b) => b.atRisk - a.atRisk || b.agents - a.agents),
    computedAt: rows.reduce<string | null>((m, r) => (r.computedAt && (!m || r.computedAt > m) ? r.computedAt : m), null),
  }
}

const RISK_ORDER = `CASE COALESCE(risk, 'no_history') WHEN 'critical' THEN 0 WHEN 'at_risk' THEN 1 WHEN 'idle' THEN 2 WHEN 'healthy' THEN 3 ELSE 4 END`

export async function listFloatAgents(ctx: Ctx, filter: { risk: FloatRisk | null; query: string }, page: number, pageSize: number): Promise<Page<FloatAgentRow>> {
  await ensureFresh(ctx)
  const like = filter.query ? `%${filter.query.toLowerCase()}%` : null
  const base = `SELECT * FROM (${SNAPSHOT_SQL}) s WHERE ($1::text IS NULL OR lower(name || ' ' || COALESCE(business_name, '') || ' ' || COALESCE(code, '') || ' ' || COALESCE(msisdn, '') || ' ' || COALESCE(area, '')) LIKE $1)`
  const facets = await ctx.db.query<{ risk: string; n: number }>(`SELECT COALESCE(risk, 'no_history') AS risk, count(*)::int AS n FROM (${base}) x GROUP BY 1`, [like])
  const rows = await ctx.db.query<SnapshotRow>(
    `SELECT * FROM (${base}) x WHERE ($2::text IS NULL OR COALESCE(risk, 'no_history') = $2) ORDER BY ${RISK_ORDER}, hours_to_min NULLS LAST, idle_cents DESC NULLS LAST, name LIMIT $3 OFFSET $4`,
    [like, filter.risk, pageSize, (page - 1) * pageSize],
  )
  const counts = facetCounts(facets, { risk: filter.risk })
  const total = filter.risk ? counts[`risk:${filter.risk}`] ?? 0 : counts['risk:all'] ?? 0
  return { items: rows.map(toRow), total, page, pageSize, counts }
}

export async function floatAgentDetail(ctx: Ctx, id: string, now = Date.now()): Promise<FloatAgentDetail> {
  const [agent] = await ctx.db.query<UserRow>(`SELECT * FROM users WHERE id = $1 AND role = 'agent'`, [id])
  if (!agent) throw notFound('Agent not found')
  const { mode, params } = await getFloatParams(ctx.db)
  const f = await forecastFor(ctx.db, agent, params, now)
  await saveSnapshot(ctx.db, agent.id, f, now)
  const [row] = await ctx.db.query<SnapshotRow>(`${SNAPSHOT_SQL} AND u.id = $1`, [id])
  const s = await agentSettings(ctx.db, id)
  return {
    enabled: mode !== 'off',
    agent: toRow(row),
    forecast: toForecast(f, now),
    alerts: await recentAlerts(ctx.db, id, true),
    recommendations: await recommendationsFor(ctx.db, agent, f, params, now),
    settings: { minFloat: s.minFloatCents === null ? null : fromCents(s.minFloatCents), alertsEnabled: s.alertsEnabled },
  }
}

export async function setFloatAgentSettings(q: Queryable, id: string, body: { minFloat: number | null; alertsEnabled: boolean }, by: string) {
  const [agent] = await q.query<{ id: string }>(`SELECT id FROM users WHERE id = $1 AND role = 'agent'`, [id])
  if (!agent) throw notFound('Agent not found')
  await q.query(
    `INSERT INTO float_agent_settings (user_id, min_float_cents, alerts_enabled, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET min_float_cents = EXCLUDED.min_float_cents, alerts_enabled = EXCLUDED.alerts_enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [id, body.minFloat === null ? null : Math.round(body.minFloat * 100), body.alertsEnabled, by],
  )
}

export async function getFloatSettings(q: Queryable): Promise<FloatSettings> {
  const { mode, version, params } = await getFloatParams(q)
  return { mode, version, params: { ...params } }
}

export async function setFloatSettings(q: Queryable, body: { mode: FloatSettings['mode']; params: Record<string, number>; note: string }, by: string): Promise<FloatSettings> {
  await setModel(q, 'float_optimizer', body, by)
  return getFloatSettings(q)
}
