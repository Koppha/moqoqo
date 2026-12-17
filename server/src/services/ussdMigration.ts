// USSD → EcoCash App migration. Contract: shared/api.ts "USSD → EcoCash App migration".
//
// 1. Persona: each USSD customer's USSD use, wallet payments, cash-in/out, phone and app use.
// 2. Propensity: an explainable points score → High / Medium / Low (AI governance "app_migration").
// 3. Triggers: USSD use (reported by EcoCash's USSD platform), money received, low balance; the sweep also sends
//    reminders when nothing happened.
// 4. Next best action: the transaction they usually do by USSD, done in the app, with a campaign's offer.
// 5. Next best channel: in-app banner, push or SMS, scored from how they responded before, within their
//    notification choices ("News and offers") and quiet hours.
// 6. No action: a reminder, then another service; a cool-down and a weekly cap.
// 7. Done in the app: the reward is paid once (ledger kind 'loyalty', like EcoCash Rewards), within budget.
// A holdout group is never nudged, to measure the uplift. Every nudge is logged with its reasons.
import { createHash, randomBytes } from 'node:crypto'
import type {
  AppCampaign, AppCampaignBody, AppMigrationCustomer, AppMigrationSettings, AppMigrationSummary, AppNudge, AppPersona, AppRewardNote,
  AppRewardStatus, CampaignOffer, MigrationCategory, NudgeChannel, NudgeStage, NudgeStatus, NudgeTrigger, Offer, OfferTarget, Page,
  PersonaFeatures, PropensityBand, ScoreReason, UssdCategory, UssdEvent, UssdEventBody,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import type { TransactionRow } from '../ecocash/index'
import { AppError, notFound, validation } from '../errors'
import { facetCounts } from '../http'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents } from '../lib/money'
import { normalizeMsisdn } from '../lib/msisdn'
import { iso, isoOrNull } from '../lib/time'
import { allowed } from '../notify/index'
import type { Outbox } from '../realtime/outbox'
import { getModel, logDecision, setModel } from './ai'
import { getSetting, setSetting } from './maintenance'
import type { Pay } from './referrals'
import { getUsers, toPublicUser, type UserRow } from './users'

const HOUR = 3_600_000
const DAY = 24 * HOUR

export interface MigrationParams {
  lookbackDays: number; highAt: number; mediumAt: number; nudgeMedium: number; holdoutPct: number; maxPerWeek: number; cooldownHours: number
  reminderHours: number; validDays: number; lowBalance: number; moneyInMin: number; quietStart: number; quietEnd: number; sweepMinutes: number
}

export async function getMigrationParams(q: Queryable) {
  const m = await getModel(q, 'app_migration')
  return { mode: m.mode, version: m.version, params: m.params as unknown as MigrationParams }
}

/** Payments a customer makes themselves (what "doing it in the app" means). */
const PAYMENT_KINDS = ['send', 'mpho', 'request', 'bill', 'merchant', 'tap', 'qr', 'service', 'cashout', 'market', 'ecosure']
/** Money in that can trigger a nudge. */
const MONEY_IN_KINDS = ['send', 'mpho', 'request', 'cashin', 'claim', 'topup', 'loan', 'remit']

/** The app transaction's category, as campaigns and USSD use name it. */
export function categoryOf(kind: string): MigrationCategory | null {
  switch (kind) {
    case 'send': case 'mpho': case 'request': return 'send'
    case 'bill': return 'bill'
    case 'merchant': case 'tap': case 'qr': case 'market': return 'merchant'
    case 'service': return 'airtime'
    case 'cashout': return 'cashout'
    case 'topup': return 'topup'
    default: return null
  }
}

const lesothoHour = (ms: number) => (new Date(ms).getUTCHours() + 2) % 24
export function inQuietHours(ms: number, p: Pick<MigrationParams, 'quietStart' | 'quietEnd'>) {
  const h = lesothoHour(ms)
  if (p.quietStart === p.quietEnd) return false
  return p.quietStart < p.quietEnd ? h >= p.quietStart && h < p.quietEnd : h >= p.quietStart || h < p.quietEnd
}

/** Stable control group: the same customer stays in (or out of) the holdout while the % is unchanged. */
export function inHoldout(userId: string, pct: number) {
  if (pct <= 0) return false
  if (pct >= 100) return true
  return createHash('sha256').update(`holdout:${userId}`).digest().readUInt32BE(0) % 100 < pct
}

// ---------- 1 + 2. persona and propensity ----------

/** The points model, pure and explainable. */
export function scorePersona(f: PersonaFeatures, p: Pick<MigrationParams, 'highAt' | 'mediumAt'>): { score: number; band: PropensityBand; reasons: ScoreReason[] } {
  const reasons: ScoreReason[] = []
  const add = (feature: ScoreReason['feature'], points: number, detail: string) => reasons.push({ feature, points, detail })
  if (f.smartphone) add('mig_device', 30, `Has the EcoCash Super App on ${f.platform === 'ios' ? 'an iPhone' : f.platform === 'android' ? 'an Android phone' : 'a smartphone'}`)
  else add('mig_device', 0, 'No smartphone with the app seen: USSD only so far')
  if (f.lastAppUseDays !== null && f.lastAppUseDays <= 7) add('mig_recent_use', 20, 'Used the app in the last 7 days')
  else if (f.lastAppUseDays !== null && f.lastAppUseDays <= 30) add('mig_recent_use', 10, `Last used the app ${f.lastAppUseDays} days ago`)
  else add('mig_recent_use', 0, f.lastAppUseDays === null ? 'Never signed in to the app' : `Not in the app for ${f.lastAppUseDays} days`)
  if (f.appEvents >= 20) add('mig_app_activity', 10, `${f.appEvents} app screens opened recently`)
  else if (f.appEvents >= 1) add('mig_app_activity', 5, `${f.appEvents} app screens opened recently`)
  if (f.appPayments >= 5) add('mig_app_payments', 15, `${f.appPayments} payments in the app already`)
  else if (f.appPayments >= 1) add('mig_app_payments', 10, `${f.appPayments} payment${f.appPayments === 1 ? '' : 's'} in the app already`)
  if (f.ussdCount >= 10) add('mig_ussd_use', 15, `${f.ussdCount} USSD transactions: a regular wallet user`)
  else if (f.ussdCount >= 3) add('mig_ussd_use', 10, `${f.ussdCount} USSD transactions`)
  else if (f.ussdCount >= 1) add('mig_ussd_use', 5, `${f.ussdCount} USSD transaction${f.ussdCount === 1 ? '' : 's'}`)
  const value = f.ussdValue + f.appValue
  if (value >= 2000) add('mig_value', 10, `Moves ${formatM(value * 100)} a month or more`)
  else if (value >= 500) add('mig_value', 5, `Moves ${formatM(value * 100)}`)
  if (f.cashIns + f.cashOuts >= 4 && f.appPayments === 0) add('mig_cash', -10, `Mostly cash: ${f.cashIns} cash-ins and ${f.cashOuts} cash-outs, no app payments`)
  if (f.kycTier >= 2) add('mig_kyc', 5, 'Full KYC (tier 2)')
  const score = Math.max(0, Math.min(100, reasons.reduce((a, r) => a + r.points, 0)))
  const band: PropensityBand = score >= p.highAt ? 'high' : score >= p.mediumAt ? 'medium' : 'low'
  return { score, band, reasons }
}

export async function personaFeatures(q: Queryable, user: UserRow, p: MigrationParams, now = Date.now()): Promise<PersonaFeatures> {
  const since = new Date(now - p.lookbackDays * DAY)
  const ussd = await q.query<{ category: UssdCategory; biller: string | null; n: number; v: string }>(
    `SELECT category, biller, count(*)::int AS n, COALESCE(sum(amount_cents), 0)::bigint AS v FROM ussd_events WHERE user_id = $1 AND at >= $2 GROUP BY category, biller`,
    [user.id, since],
  )
  const categories: Partial<Record<UssdCategory, number>> = {}
  let ussdCount = 0
  let ussdValue = 0
  let top: { category: UssdCategory; biller: string | null; n: number } | null = null
  for (const r of ussd) {
    categories[r.category] = (categories[r.category] ?? 0) + r.n
    ussdCount += r.n
    ussdValue += Number(r.v)
  }
  // The top category, then its most used biller.
  const topCategory = (Object.entries(categories) as [UssdCategory, number][]).filter(([c]) => c !== 'balance').sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  if (topCategory) top = ussd.filter((r) => r.category === topCategory).sort((a, b) => b.n - a.n)[0] ?? null
  let typicalAmount: number | null = null
  if (top) {
    const [last] = await q.query<{ amount_cents: string }>(
      'SELECT amount_cents FROM ussd_events WHERE user_id = $1 AND category = $2 AND biller IS NOT DISTINCT FROM $3 AND amount_cents > 0 ORDER BY at DESC LIMIT 1',
      [user.id, top.category, top.biller],
    )
    typicalAmount = last ? fromCents(Number(last.amount_cents)) : null
  }
  const [app] = await q.query<{ n: number; v: string }>(
    `SELECT count(*)::int AS n, COALESCE(sum(amount_cents), 0)::bigint AS v FROM transactions WHERE from_user_id = $1 AND created_at >= $2 AND channel = 'app' AND kind = ANY($3)`,
    [user.id, since, PAYMENT_KINDS],
  )
  const [cash] = await q.query<{ ins: number; outs: number }>(
    `SELECT count(*) FILTER (WHERE kind = 'cashin' AND to_user_id = $1)::int AS ins, count(*) FILTER (WHERE kind = 'cashout' AND from_user_id = $1)::int AS outs
     FROM transactions WHERE (to_user_id = $1 OR from_user_id = $1) AND created_at >= $2`,
    [user.id, since],
  )
  const [device] = await q.query<{ platform: 'android' | 'ios' }>(
    `SELECT platform FROM bound_devices WHERE user_id = $1 AND app = 'customer' AND unbound_at IS NULL ORDER BY bound_at DESC LIMIT 1`, [user.id],
  )
  const [push] = await q.query<{ platform: string }>('SELECT platform FROM devices WHERE user_id = $1 LIMIT 1', [user.id])
  const [session] = await q.query<{ at: Date | null }>(`SELECT max(last_used_at) AS at FROM sessions WHERE user_id = $1 AND app = 'customer'`, [user.id])
  const [events] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM app_events WHERE user_id = $1 AND at >= $2', [user.id, since])
  const [fresh] = await q.query<{ balance_cents: string; kyc_tier: number }>('SELECT balance_cents, kyc_tier FROM users WHERE id = $1', [user.id])
  const lastUse = session?.at ? new Date(session.at).getTime() : null
  const pushPlatform = push?.platform === 'ios' || push?.platform === 'android' ? push.platform : null
  return {
    ussdCount,
    ussdValue: fromCents(ussdValue),
    categories,
    topCategory,
    topBiller: top?.biller ?? null,
    typicalAmount,
    appPayments: app.n,
    appValue: fromCents(Number(app.v)),
    cashIns: cash.ins,
    cashOuts: cash.outs,
    smartphone: !!device || !!push,
    platform: device?.platform ?? pushPlatform,
    pushToken: !!push,
    lastAppUseDays: lastUse === null ? null : Math.max(0, Math.floor((now - lastUse) / DAY)),
    appEvents: events.n,
    kycTier: Number(fresh?.kyc_tier ?? user.kyc_tier),
    balance: fromCents(Number(fresh?.balance_cents ?? user.balance_cents)),
  }
}

interface PersonaRow { user_id: string; computed_at: Date; score: number; band: PropensityBand; holdout: boolean; features: PersonaFeatures; reasons: ScoreReason[] }

export async function refreshPersona(q: Queryable, user: UserRow, p: MigrationParams, now = Date.now()) {
  const features = await personaFeatures(q, user, p, now)
  const { score, band, reasons } = scorePersona(features, p)
  const holdout = inHoldout(user.id, p.holdoutPct)
  await q.query(
    `INSERT INTO app_personas (user_id, computed_at, score, band, holdout, ussd_count, app_count, features, reasons) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id) DO UPDATE SET computed_at = $2, score = $3, band = $4, holdout = $5, ussd_count = $6, app_count = $7, features = $8, reasons = $9`,
    [user.id, new Date(now), score, band, holdout, features.ussdCount, features.appPayments, JSON.stringify(features), JSON.stringify(reasons)],
  )
  return { features, score, band, reasons, holdout }
}

// ---------- 4. next best action ----------

export interface CampaignRow {
  id: string; name: string; enabled: boolean; category: MigrationCategory; offer: CampaignOffer; cashback_cents: string; cashback_pct: string; cashback_max_cents: string
  bundle_code: string | null; bundle_label: string | null; bundle_value_cents: string; min_amount_cents: string; budget_cents: string; spent_cents: string
  per_customer: number; starts_at: Date; ends_at: Date | null; created_at: Date
}

/** What a campaign pays for a payment of `amountCents` (cash, or the bundle's value). */
export function rewardCents(c: CampaignRow, amountCents: number): number {
  if (c.offer === 'cashback') {
    const fixed = Number(c.cashback_cents)
    if (fixed > 0) return fixed
    const pct = Math.round((amountCents * Number(c.cashback_pct)) / 100)
    const max = Number(c.cashback_max_cents)
    return max > 0 ? Math.min(pct, max) : pct
  }
  if (c.offer === 'bundle') return Number(c.bundle_value_cents)
  return 0
}

function rewardText(c: CampaignRow | null): string {
  if (!c) return ''
  switch (c.offer) {
    case 'cashback': {
      const fixed = Number(c.cashback_cents)
      if (fixed > 0) return `get ${short(fixed)} cashback`
      const max = Number(c.cashback_max_cents)
      return `get ${Number(c.cashback_pct)}% cashback${max > 0 ? ` (up to ${short(max)})` : ''}`
    }
    case 'fee_waiver': return 'pay no fee'
    case 'bundle': return `get ${c.bundle_label ?? 'free data'} free`
    default: return ''
  }
}

/** "M10" or "M12.50". */
const short = (cents: number) => (cents % 100 === 0 ? `M${(cents / 100).toLocaleString('en')}` : formatM(cents))

/** Picks the campaign for this category that still has budget and that this customer can still get. */
async function pickCampaign(q: Queryable, userId: string, category: string, now: number): Promise<CampaignRow | null> {
  const rows = await q.query<CampaignRow & { mine: number }>(
    `SELECT c.*, (SELECT count(*)::int FROM app_rewards r WHERE r.campaign_id = c.id AND r.user_id = $2 AND r.status IN ('paid', 'pending', 'delivered')) AS mine
     FROM app_campaigns c
     WHERE c.enabled AND c.starts_at <= $3 AND (c.ends_at IS NULL OR c.ends_at > $3) AND c.spent_cents < c.budget_cents
       AND (c.category = $1 OR (c.category = 'any' AND $1 <> 'topup'))
     ORDER BY (c.category = $1) DESC, c.created_at`,
    [category, userId, new Date(now)],
  )
  return rows.find((c) => c.mine < c.per_customer) ?? null
}

const ACTION: Record<string, (biller: string | null, amount: number | null) => string> = {
  bill: (b, a) => (b ? `pay ${b}${a ? ` ${short(Math.round(a * 100))}` : ''}` : 'pay your bills'),
  send: () => 'send money',
  merchant: () => 'pay at shops',
  airtime: () => 'buy airtime and data',
  cashout: () => 'cash out at agents and ATMs',
  topup: () => 'add money from your bank card',
  any: () => 'pay and send money',
}
function targetFor(category: string, biller: string | null): OfferTarget {
  switch (category) {
    case 'bill': return biller && /lec/i.test(biller) ? 'lec' : 'money'
    case 'send': return 'send'
    case 'airtime': return 'service:svc-airtime'
    case 'cashout': return 'atm'
    case 'topup': return 'topup'
    default: return 'money'
  }
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

interface Action { category: string; biller: string | null; amount: number | null; target: OfferTarget; campaign: CampaignRow | null; title: string; body: string }

async function nextBestAction(q: Queryable, user: UserRow, f: PersonaFeatures, trigger: NudgeTrigger, stage: NudgeStage, previous: { category: string; campaign_id: string | null } | null, p: MigrationParams, now: number): Promise<Action> {
  const usual = (f.topCategory && f.topCategory in ACTION ? f.topCategory : 'any') as string
  let category = trigger === 'low_balance' ? 'topup' : usual
  if (stage === 'reminder' && previous) category = previous.category
  if (stage === 'alternative') {
    // Another service: their next most used USSD service, else bill pay (or send money when bills were the first).
    const used = (Object.entries(f.categories) as [UssdCategory, number][]).filter(([c]) => c in ACTION && c !== previous?.category).sort((a, b) => b[1] - a[1])
    category = used[0]?.[0] ?? (previous?.category === 'bill' ? 'send' : 'bill')
  }
  // The biller and amount they use by USSD, when the action is that same service.
  const biller = category === usual ? f.topBiller : null
  const amount = category === usual ? f.typicalAmount : null
  const campaign = stage === 'reminder' && previous?.campaign_id
    ? ((await q.query<CampaignRow>('SELECT * FROM app_campaigns WHERE id = $1 AND enabled', [previous.campaign_id]))[0] ?? null)
    : await pickCampaign(q, user.id, category, now)
  const action = (ACTION[category] ?? ACTION.any)(biller, amount)
  const reward = rewardText(campaign)
  const withReward = reward ? ` and ${reward}` : ''
  const ends = new Date(now + p.validDays * DAY).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Maseru' })
  const title = stage === 'reminder' ? `Reminder: ${action} in the app` : stage === 'alternative' ? `Try the app to ${action}` : `${cap(action)} in the EcoCash App`
  const lead = stage === 'reminder' ? '' : stage === 'alternative' ? 'Have you tried? ' : trigger === 'money_in' ? 'You\'ve received money. ' : trigger === 'low_balance' ? 'Running low? ' : 'You just used USSD. Next time, '
  const verb = lead.endsWith('Next time, ') ? action : cap(action)
  const body = `${lead}${verb} in the EcoCash App${withReward}.${campaign ? ` Offer ends ${ends}.` : ''}`
  return { category, biller, amount, target: targetFor(category, biller), campaign, title, body }
}

// ---------- 5. next best channel ----------

export interface ChannelChoice { channel: NudgeChannel | null; scores: Partial<Record<NudgeChannel, number>>; reasons: string[] }

export async function chooseChannel(q: Queryable, user: UserRow, f: PersonaFeatures, p: MigrationParams, now: number): Promise<ChannelChoice> {
  const prefRows = await q.query<{ channel: string; category: string; enabled: boolean }>('SELECT channel, category, enabled FROM notification_prefs WHERE user_id = $1', [user.id])
  const prefs = new Map(prefRows.map((r) => [`${r.channel}:${r.category}`, r.enabled]))
  const past = await q.query<{ channel: NudgeChannel; sent: number; converted: number }>(
    `SELECT channel, count(*)::int AS sent, count(*) FILTER (WHERE converted_at IS NOT NULL OR opened_at IS NOT NULL)::int AS converted FROM app_nudges WHERE user_id = $1 AND NOT shadow GROUP BY channel`,
    [user.id],
  )
  const quiet = inQuietHours(now, p)
  const base: Partial<Record<NudgeChannel, number>> = {}
  const reasons: string[] = []
  if (f.smartphone || (f.lastAppUseDays !== null && f.lastAppUseDays <= 60)) base.inapp = 0.5 + (f.lastAppUseDays !== null && f.lastAppUseDays <= 7 ? 0.15 : 0)
  else reasons.push('In-app banner: they don\'t use the app')
  if (f.pushToken && allowed(prefs, 'push', 'news')) base.push = quiet ? undefined : 0.45
  else reasons.push(f.pushToken ? 'Push: "News and offers" is off for them' : 'Push: no phone registered for push')
  if (user.msisdn && allowed(prefs, 'sms', 'news')) base.sms = quiet ? undefined : 0.35 + (f.smartphone ? 0 : 0.1)
  else reasons.push('SMS: "News and offers" is off for them')
  if (quiet && (base.push === undefined || base.sms === undefined)) reasons.push('Quiet hours: no SMS or push now')
  const scores: Partial<Record<NudgeChannel, number>> = {}
  for (const ch of ['inapp', 'push', 'sms'] as NudgeChannel[]) {
    const b = base[ch]
    if (b === undefined) continue
    const h = past.find((x) => x.channel === ch)
    // Smoothed response rate: their own history pulls the prior towards what worked for them.
    scores[ch] = Math.round(((h?.converted ?? 0) + b * 2) / ((h?.sent ?? 0) + 2) * 100) / 100
  }
  const channel = (Object.entries(scores) as [NudgeChannel, number][]).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  if (channel) reasons.unshift(`${channel === 'inapp' ? 'In-app banner' : channel === 'push' ? 'Push' : 'SMS'} scored ${scores[channel]} (${Object.entries(scores).map(([k, v]) => `${k} ${v}`).join(', ')})`)
  return { channel, scores, reasons }
}

// ---------- 3 + 6. triggers, cadence and sending ----------

export interface EvaluateResult { nudgeId?: string; skipped?: string }

/** A trigger fired for this customer: refresh the persona and, if the rules allow, send the next nudge. */
export async function evaluateCustomer(ctx: Ctx, user: UserRow, trigger: NudgeTrigger, now = Date.now()): Promise<EvaluateResult> {
  const { mode, version, params: p } = await getMigrationParams(ctx.db)
  if (mode === 'off') return { skipped: 'off' }
  if (user.role !== 'customer' || user.kind !== 'person' || user.status !== 'active') return { skipped: 'not_customer' }
  const persona = await refreshPersona(ctx.db, user, p, now)
  if (persona.holdout) return { skipped: 'holdout' }
  if (persona.features.ussdCount === 0) return { skipped: 'no_ussd' }
  if (persona.band === 'low' || (persona.band === 'medium' && !p.nudgeMedium)) return { skipped: 'propensity' }
  await ctx.db.query(`UPDATE app_nudges SET status = 'expired' WHERE user_id = $1 AND status = 'open' AND expires_at <= $2`, [user.id, new Date(now)])
  const [open] = await ctx.db.query<{ id: string; stage: NudgeStage; category: string; campaign_id: string | null; created_at: Date }>(
    `SELECT id, stage, category, campaign_id, created_at FROM app_nudges WHERE user_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1`, [user.id],
  )
  let stage: NudgeStage = 'offer'
  if (open) {
    if (now - new Date(open.created_at).getTime() < p.reminderHours * HOUR) return { skipped: 'waiting' }
    if (open.stage === 'alternative') return { skipped: 'done' }
    stage = open.stage === 'offer' ? 'reminder' : 'alternative'
  }
  const [week] = await ctx.db.query<{ n: number; last: Date | null }>(
    'SELECT count(*)::int AS n, max(created_at) AS last FROM app_nudges WHERE user_id = $1 AND created_at > $2', [user.id, new Date(now - 7 * DAY)],
  )
  if (week.n >= p.maxPerWeek) return { skipped: 'week_limit' }
  if (week.last && now - new Date(week.last).getTime() < p.cooldownHours * HOUR) return { skipped: 'cooldown' }
  const action = await nextBestAction(ctx.db, user, persona.features, open ? 'reminder' : trigger, stage, open ?? null, p, now)
  const choice = await chooseChannel(ctx.db, user, persona.features, p, now)
  if (!choice.channel) return { skipped: 'no_channel' }
  const channel = choice.channel
  const shadow = mode === 'shadow'
  const code = randomBytes(6).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8).padEnd(8, '0')
  const id = newId()
  const linkBase = (await getSetting<string>(ctx.db, 'app_migration_link_base')) ?? ''
  const smsText = `${action.body}${linkBase ? ` Open: ${linkBase.replace(/\/+$/, '')}/m/${code}` : ''}`
  await ctx.tx(async (q) => {
    if (open) await q.query(`UPDATE app_nudges SET status = 'replaced' WHERE id = $1 AND status = 'open'`, [open.id])
    await q.query(
      `INSERT INTO app_nudges (id, user_id, campaign_id, trigger, stage, category, channel, title, body, target, code, shadow, score, band, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [id, user.id, action.campaign?.id ?? null, open ? 'reminder' : trigger, stage, action.category, channel, action.title, action.body, action.target, code, shadow,
        persona.score, persona.band, new Date(now + p.validDays * DAY), new Date(now)],
    )
    const decisionId = await logDecision(q, {
      model: 'app_migration', version, shadow, userId: user.id, score: persona.score, outcome: 'info',
      reasons: [
        ...persona.reasons,
        { feature: 'mig_action', points: 0, detail: `${stage} (${open ? 'reminder' : trigger}): ${action.title}${action.campaign ? ` · ${action.campaign.name}` : ' · no offer'}` },
        ...choice.reasons.map((detail) => ({ feature: 'mig_channel' as const, points: 0, detail })),
      ],
      summary: `${persona.band} propensity (${persona.score}) · ${channel} · ${action.body}`.slice(0, 280),
      kind: `nudge_${stage}`,
    })
    await q.query('UPDATE app_nudges SET decision_id = $2 WHERE id = $1', [id, decisionId])
  })
  if (!shadow && channel !== 'inapp') {
    // In-app nudges are the Home banner; push and SMS follow the customer's "News and offers" choice.
    await ctx.notifier.send({ userIds: [user.id], category: 'news', title: action.title, body: channel === 'sms' ? smsText : action.body, channels: [channel], data: { url: '/', nudge: id } })
  }
  return { nudgeId: id }
}

/** One pass: money received and low balances (USSD users), reminders, bundle rewards to deliver, personas. */
export async function runMigrationSweep(ctx: Ctx, now = Date.now()): Promise<{ evaluated: number; nudges: number }> {
  const { mode, params: p } = await getMigrationParams(ctx.db)
  if (mode === 'off') return { evaluated: 0, nudges: 0 }
  await ctx.db.query(`UPDATE app_nudges SET status = 'expired' WHERE status = 'open' AND expires_at <= $1`, [new Date(now)])
  await deliverPendingRewards(ctx)
  const lastIso = await getSetting<string>(ctx.db, 'app_migration_last_sweep')
  const since = new Date(lastIso ? Math.max(new Date(lastIso).getTime(), now - DAY) : now - p.sweepMinutes * 60_000)
  const lookback = new Date(now - p.lookbackDays * DAY)
  const ussdUsers = `SELECT DISTINCT user_id FROM ussd_events WHERE user_id IS NOT NULL AND at >= $1`
  const moneyIn = await ctx.db.query<{ id: string }>(
    `SELECT DISTINCT t.to_user_id AS id FROM transactions t WHERE t.created_at >= $2 AND t.kind = ANY($3) AND t.amount_cents >= $4 AND t.to_user_id IN (${ussdUsers})`,
    [lookback, since, MONEY_IN_KINDS, Math.round(p.moneyInMin * 100)],
  )
  const low = await ctx.db.query<{ id: string }>(`SELECT id FROM users WHERE role = 'customer' AND balance_cents < $2 AND id IN (${ussdUsers})`, [lookback, Math.round(p.lowBalance * 100)])
  const due = await ctx.db.query<{ id: string }>(`SELECT DISTINCT user_id AS id FROM app_nudges WHERE status = 'open' AND created_at <= $1`, [new Date(now - p.reminderHours * HOUR)])
  const all = await ctx.db.query<{ id: string }>(`${ussdUsers.replace('DISTINCT user_id', 'DISTINCT user_id AS id')}`, [lookback])
  const plan = new Map<string, NudgeTrigger>()
  for (const r of due) plan.set(r.id, 'reminder')
  for (const r of low) if (!plan.has(r.id)) plan.set(r.id, 'low_balance')
  for (const r of moneyIn) if (!plan.has(r.id)) plan.set(r.id, 'money_in')
  const users = await getUsers(ctx.db, [...new Set([...plan.keys(), ...all.map((r) => r.id)])])
  let nudges = 0
  for (const [id, u] of users) {
    const trigger = plan.get(id)
    if (trigger) {
      const r = await evaluateCustomer(ctx, u, trigger, now)
      if (r.nudgeId) nudges++
    } else {
      await refreshPersona(ctx.db, u, p, now)
    }
  }
  await setSetting(ctx.db, 'app_migration_last_sweep', new Date(now).toISOString())
  return { evaluated: users.size, nudges }
}

export function createMigrationSweeper(ctx: Ctx, tickMs = 60_000) {
  let timer: NodeJS.Timeout | null = null
  let busy = false
  let last = 0
  const sweep = async (force = false) => {
    if (busy) return null
    busy = true
    try {
      const { mode, params } = await getMigrationParams(ctx.db)
      if (mode === 'off' || (!force && Date.now() - last < params.sweepMinutes * 60_000)) return null
      last = Date.now()
      return await runMigrationSweep(ctx)
    } catch (err) {
      ctx.log.error({ err }, 'app migration sweep failed')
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

// ---------- USSD use coming in ----------

const zCategory = new Set<string>(['send', 'bill', 'merchant', 'airtime', 'cashout', 'cashin', 'balance', 'other'])

/** Records USSD use; a fresh event (last hour) is a real-time trigger for that customer. */
export async function recordUssdEvents(ctx: Ctx, events: UssdEventBody[], source: 'gateway' | 'portal', now = Date.now()): Promise<{ recorded: number; nudges: number }> {
  let recorded = 0
  const touched = new Map<string, number>()
  for (const e of events) {
    if (!zCategory.has(e.category)) throw validation(`Unknown USSD category ${e.category}`)
    const msisdn = normalizeMsisdn(e.msisdn)
    const at = e.at ? new Date(e.at) : new Date(now)
    if (Number.isNaN(at.getTime())) throw validation('at must be a date and time')
    const [u] = await ctx.db.query<{ id: string }>('SELECT id FROM users WHERE msisdn = $1', [msisdn])
    const rows = await ctx.db.query<{ id: string }>(
      `INSERT INTO ussd_events (id, user_id, msisdn, category, biller, amount_cents, at, source, external_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (external_id) DO NOTHING RETURNING id`,
      [newId(), u?.id ?? null, msisdn, e.category, e.biller?.trim() || null, Math.max(0, Math.round((e.amount ?? 0) * 100)), at, source, e.externalId ?? null],
    )
    if (!rows.length) continue
    recorded++
    if (u && e.category !== 'balance' && now - at.getTime() < HOUR) touched.set(u.id, at.getTime())
  }
  let nudges = 0
  const users = await getUsers(ctx.db, [...touched.keys()])
  for (const u of users.values()) {
    const r = await evaluateCustomer(ctx, u, 'ussd', now)
    if (r.nudgeId) nudges++
  }
  return { recorded, nudges }
}

// ---------- 7. completing it in the app ----------

/** Ledger hook (context.ts), inside every transfer's transaction: an open nudge's transaction done in the app. */
export async function migrationForTransfer(q: Queryable, out: Outbox | undefined, pay: Pay, tx: TransactionRow): Promise<void> {
  const category = categoryOf(tx.kind)
  if (!category) return
  const userId = category === 'topup' ? tx.to_user_id : tx.from_user_id
  if (!userId) return
  const nudges = await q.query<{ id: string; category: string; campaign_id: string | null; shadow: boolean; title: string }>(
    `SELECT id, category, campaign_id, shadow, title FROM app_nudges WHERE user_id = $1 AND status = 'open' AND expires_at > now() ORDER BY created_at DESC FOR UPDATE`,
    [userId],
  )
  if (!nudges.length) return
  const amountCents = Number(tx.amount_cents)
  for (const n of nudges) {
    const [c] = n.campaign_id ? await q.query<CampaignRow>('SELECT * FROM app_campaigns WHERE id = $1 FOR UPDATE', [n.campaign_id]) : []
    const matches = n.category === category || (c?.category === 'any' && category !== 'topup') || (n.category === 'any' && category !== 'topup')
    if (!matches) continue
    await q.query(`UPDATE app_nudges SET status = 'converted', converted_at = now(), conversion_tx_id = $2 WHERE id = $1`, [n.id, tx.id])
    if (n.shadow || !c || c.offer === 'none') return
    if (amountCents < Number(c.min_amount_cents)) return
    const [mine] = await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_rewards WHERE campaign_id = $1 AND user_id = $2 AND status IN ('paid', 'pending', 'delivered')`, [c.id, userId],
    )
    let status: AppRewardStatus
    let cents = c.offer === 'fee_waiver' ? 0 : rewardCents(c, amountCents)
    if (mine.n >= c.per_customer) {
      status = 'limit'
      cents = 0
    } else {
      const [ok] = cents > 0
        ? await q.query<{ id: string }>('UPDATE app_campaigns SET spent_cents = spent_cents + $2, updated_at = now() WHERE id = $1 AND spent_cents + $2 <= budget_cents RETURNING id', [c.id, cents])
        : [{ id: c.id }]
      if (!ok) {
        status = 'no_budget'
        cents = 0
      } else if (c.offer === 'cashback' && cents > 0) {
        await pay({ kind: 'loyalty', fromUserId: null, toUserId: userId, amountCents: cents, label: `EcoCash App reward · ${c.name}` })
        status = 'paid'
      } else if (c.offer === 'bundle') {
        status = 'pending' // delivered by the sweep (the bundle partner call is outside the payment)
      } else {
        status = 'paid'
      }
    }
    const reference = `AM${randomDigits(10)}`
    await q.query(
      `INSERT INTO app_rewards (id, nudge_id, user_id, campaign_id, tx_id, offer, amount_cents, status, reference) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (nudge_id) DO NOTHING`,
      [newId(), n.id, userId, c.id, tx.id, c.offer, cents, status, reference],
    )
    if (out && (status === 'paid' || status === 'pending')) {
      const what = c.offer === 'bundle' ? `${c.bundle_label ?? 'Your free data'} is on its way` : c.offer === 'fee_waiver' ? 'No fee on this payment' : `${short(cents)} cashback is in your wallet`
      out.notify({ userIds: [userId], category: 'money', title: 'EcoCash App reward', body: `${what}: thank you for using the EcoCash App.` })
    }
    return
  }
}

async function deliverPendingRewards(ctx: Ctx) {
  const rows = await ctx.db.query<{ id: string; user_id: string; reference: string; amount_cents: string; bundle_code: string | null; msisdn: string | null }>(
    `SELECT r.id, r.user_id, r.reference, r.amount_cents, c.bundle_code, u.msisdn FROM app_rewards r JOIN app_campaigns c ON c.id = r.campaign_id JOIN users u ON u.id = r.user_id
     WHERE r.status = 'pending' AND r.offer = 'bundle' ORDER BY r.created_at LIMIT 100`,
  )
  for (const r of rows) {
    try {
      await ctx.services.execute({ code: 'BUNDLE', executor: 'bundle', amountCents: Number(r.amount_cents), values: { number: (r.msisdn ?? '').replace(/^\+266/, ''), bundle: r.bundle_code ?? '' }, reference: r.reference })
      await ctx.db.query(`UPDATE app_rewards SET status = 'delivered' WHERE id = $1`, [r.id])
    } catch (err) {
      ctx.log.warn({ err, reward: r.id }, 'app migration bundle reward failed')
      await ctx.db.query(`UPDATE app_rewards SET status = 'failed' WHERE id = $1`, [r.id])
    }
  }
}

/** The reward a payment earned (the app's success message). */
export async function rewardForTransaction(q: Queryable, me: UserRow, txId: string): Promise<AppRewardNote> {
  const [r] = await q.query<{ offer: CampaignOffer; amount_cents: string; status: AppRewardStatus; name: string; bundle_label: string | null }>(
    `SELECT r.offer, r.amount_cents, r.status, c.name, c.bundle_label FROM app_rewards r JOIN app_campaigns c ON c.id = r.campaign_id WHERE r.tx_id = $1 AND r.user_id = $2`,
    [txId, me.id],
  )
  if (!r || !['paid', 'pending', 'delivered'].includes(r.status)) return { reward: null }
  const label = r.offer === 'bundle' ? (r.bundle_label ?? 'Free data') : r.offer === 'fee_waiver' ? 'No fee' : `${short(Number(r.amount_cents))} cashback`
  return { reward: { offer: r.offer, amount: fromCents(Number(r.amount_cents)), label, status: r.status } }
}

// ---------- 5b. the Home banner ----------

/** Open nudges as Home banners (newest first), shown before the portal's offers. */
export async function nudgeBanners(q: Queryable, me: UserRow): Promise<Offer[]> {
  if (me.role !== 'customer') return []
  const rows = await q.query<{ id: string; title: string; body: string; target: string | null; created_at: Date; expires_at: Date }>(
    `SELECT id, title, body, target, created_at, expires_at FROM app_nudges WHERE user_id = $1 AND status = 'open' AND NOT shadow AND expires_at > now() ORDER BY created_at DESC LIMIT 2`,
    [me.id],
  )
  return rows.map((r) => ({
    id: `nudge:${r.id}`,
    title: { en: r.title, st: r.title },
    body: { en: r.body, st: r.body },
    cta: { en: 'Do it now', st: 'Etsa hona joale' },
    color: '#0F766E',
    target: (r.target as OfferTarget | null) ?? 'money',
    placement: 'home',
    audience: 'all',
    startsAt: iso(r.created_at),
    endsAt: iso(r.expires_at),
    sort: 0,
    enabled: true,
  }))
}

export async function markOpened(q: Queryable, me: UserRow, id: string) {
  await q.query('UPDATE app_nudges SET opened_at = COALESCE(opened_at, now()) WHERE id = $1 AND user_id = $2', [id, me.id])
}

const DEEP_LINK: Record<string, string> = { send: 'send', lec: 'lec', money: 'money', topup: 'topup', atm: 'atm', 'service:svc-airtime': 'service/svc-airtime' }
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

/** The page an SMS link opens: records the open and offers "Open in the app". */
export async function openNudgeLink(q: Queryable, code: string): Promise<string | null> {
  const [n] = await q.query<{ id: string; title: string; body: string; target: string | null }>('SELECT id, title, body, target FROM app_nudges WHERE code = $1', [code])
  if (!n) return null
  await q.query('UPDATE app_nudges SET opened_at = COALESCE(opened_at, now()) WHERE id = $1', [n.id])
  const path = DEEP_LINK[n.target ?? ''] ?? ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>EcoCash Super App</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f4f6fb;color:#1c1f2a;display:grid;place-items:center;min-height:100vh}main{max-width:520px;padding:24px;text-align:center}
.btn{display:inline-block;background:#233c96;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:12px}.muted{color:#6b7080;font-size:14px}</style></head>
<body><main><h1>${esc(n.title)}</h1><p>${esc(n.body)}</p><a class="btn" href="moqoqo://${path}">Open EcoCash Super App</a>
<p class="muted">Don't have the app? Get EcoCash Super App from Google Play or the App Store.</p></main></body></html>`
}

// ---------- portal ----------

function toCampaign(c: CampaignRow & { nudges?: number; conversions?: number }): AppCampaign {
  return {
    id: c.id, name: c.name, enabled: c.enabled, category: c.category, offer: c.offer,
    cashback: fromCents(Number(c.cashback_cents)), cashbackPct: Number(c.cashback_pct), cashbackMax: fromCents(Number(c.cashback_max_cents)),
    bundleCode: c.bundle_code, bundleLabel: c.bundle_label, bundleValue: fromCents(Number(c.bundle_value_cents)),
    minAmount: fromCents(Number(c.min_amount_cents)), budget: fromCents(Number(c.budget_cents)), spent: fromCents(Number(c.spent_cents)),
    perCustomer: c.per_customer, startsAt: iso(c.starts_at), endsAt: isoOrNull(c.ends_at), nudges: c.nudges ?? 0, conversions: c.conversions ?? 0,
  }
}

export async function listCampaigns(q: Queryable): Promise<AppCampaign[]> {
  const rows = await q.query<CampaignRow & { nudges: number; conversions: number }>(
    `SELECT c.*, (SELECT count(*)::int FROM app_nudges n WHERE n.campaign_id = c.id AND NOT n.shadow) AS nudges,
            (SELECT count(*)::int FROM app_nudges n WHERE n.campaign_id = c.id AND NOT n.shadow AND n.converted_at IS NOT NULL) AS conversions
     FROM app_campaigns c ORDER BY c.enabled DESC, c.created_at`,
  )
  return rows.map(toCampaign)
}

export async function saveCampaign(q: Queryable, id: string | null, b: AppCampaignBody): Promise<AppCampaign> {
  if (b.offer === 'cashback' && !(b.cashback > 0) && !(b.cashbackPct > 0)) throw validation('Set a cashback amount or a percentage')
  if (b.offer === 'bundle' && (!b.bundleCode?.trim() || !b.bundleLabel?.trim())) throw validation('Set the bundle\'s price plan code and its name')
  if (b.endsAt && new Date(b.endsAt) <= new Date(b.startsAt)) throw validation('The end must be after the start')
  const values = [
    b.name.trim(), b.enabled, b.category, b.offer, Math.round(b.cashback * 100), b.cashbackPct, Math.round(b.cashbackMax * 100), b.bundleCode?.trim() || null,
    b.bundleLabel?.trim() || null, Math.round(b.bundleValue * 100), Math.round(b.minAmount * 100), Math.round(b.budget * 100), b.perCustomer, new Date(b.startsAt), b.endsAt ? new Date(b.endsAt) : null,
  ]
  let rowId = id
  if (id) {
    const r = await q.query<{ id: string }>(
      `UPDATE app_campaigns SET name=$2, enabled=$3, category=$4, offer=$5, cashback_cents=$6, cashback_pct=$7, cashback_max_cents=$8, bundle_code=$9, bundle_label=$10,
       bundle_value_cents=$11, min_amount_cents=$12, budget_cents=$13, per_customer=$14, starts_at=$15, ends_at=$16, updated_at=now() WHERE id=$1 RETURNING id`,
      [id, ...values],
    )
    if (!r.length) throw notFound('No such campaign')
  } else {
    rowId = newId()
    await q.query(
      `INSERT INTO app_campaigns (id, name, enabled, category, offer, cashback_cents, cashback_pct, cashback_max_cents, bundle_code, bundle_label, bundle_value_cents,
       min_amount_cents, budget_cents, per_customer, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [rowId, ...values],
    )
  }
  const all = await listCampaigns(q)
  return all.find((c) => c.id === rowId)!
}

interface NudgeRow {
  id: string; user_id: string; campaign_id: string | null; campaign_name: string | null; trigger: NudgeTrigger; stage: NudgeStage; category: string; channel: NudgeChannel
  title: string; body: string; shadow: boolean; status: NudgeStatus; score: number | null; band: PropensityBand | null; opened_at: Date | null; expires_at: Date
  converted_at: Date | null; created_at: Date; r_offer: CampaignOffer | null; r_amount: string | null; r_status: AppRewardStatus | null
}
const NUDGE_SELECT = `SELECT n.*, c.name AS campaign_name, r.offer AS r_offer, r.amount_cents AS r_amount, r.status AS r_status
  FROM app_nudges n LEFT JOIN app_campaigns c ON c.id = n.campaign_id LEFT JOIN app_rewards r ON r.nudge_id = n.id`

async function toNudges(q: Queryable, rows: NudgeRow[]): Promise<AppNudge[]> {
  const users = await getUsers(q, [...new Set(rows.map((r) => r.user_id))])
  return rows.map((r) => {
    const u = users.get(r.user_id)
    return {
      id: r.id, user: u ? toPublicUser(u) : null, campaign: r.campaign_id ? { id: r.campaign_id, name: r.campaign_name ?? '' } : null,
      trigger: r.trigger, stage: r.stage, category: r.category, channel: r.channel, title: r.title, body: r.body, shadow: r.shadow, status: r.status,
      score: r.score, band: r.band, openedAt: isoOrNull(r.opened_at), expiresAt: iso(r.expires_at), convertedAt: isoOrNull(r.converted_at),
      reward: r.r_offer ? { offer: r.r_offer, amount: fromCents(Number(r.r_amount ?? 0)), status: r.r_status! } : null, createdAt: iso(r.created_at),
    }
  })
}

export async function listNudges(q: Queryable, f: { status: NudgeStatus | null; channel: NudgeChannel | null }, page: number, pageSize: number): Promise<Page<AppNudge>> {
  const where = `WHERE ($1::text IS NULL OR n.status = $1) AND ($2::text IS NULL OR n.channel = $2)`
  const [{ n }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_nudges n ${where}`, [f.status, f.channel])
  const rows = await q.query<NudgeRow>(`${NUDGE_SELECT} ${where} ORDER BY n.created_at DESC LIMIT $3 OFFSET $4`, [f.status, f.channel, pageSize, (page - 1) * pageSize])
  const facets = await q.query<{ status: string; channel: string; n: number }>('SELECT status, channel, count(*)::int AS n FROM app_nudges GROUP BY status, channel')
  return { items: await toNudges(q, rows), total: n, page, pageSize, counts: facetCounts(facets, { status: f.status, channel: f.channel }) }
}

async function toPersonas(q: Queryable, rows: PersonaRow[]): Promise<AppPersona[]> {
  const users = await getUsers(q, rows.map((r) => r.user_id))
  return rows.flatMap((r) => {
    const u = users.get(r.user_id)
    return u ? [{ user: toPublicUser(u), score: r.score, band: r.band, holdout: r.holdout, features: r.features, reasons: r.reasons, computedAt: iso(r.computed_at) }] : []
  })
}

export async function listPersonas(q: Queryable, f: { band: PropensityBand | null; query: string }, page: number, pageSize: number): Promise<Page<AppPersona>> {
  const like = f.query ? `%${f.query.toLowerCase()}%` : null
  const where = `WHERE ($1::text IS NULL OR p.band = $1) AND ($2::text IS NULL OR lower(u.name) LIKE $2 OR u.msisdn LIKE $2)`
  const [{ n }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_personas p JOIN users u ON u.id = p.user_id ${where}`, [f.band, like])
  const rows = await q.query<PersonaRow>(
    `SELECT p.* FROM app_personas p JOIN users u ON u.id = p.user_id ${where} ORDER BY p.ussd_count DESC, p.score DESC LIMIT $3 OFFSET $4`, [f.band, like, pageSize, (page - 1) * pageSize],
  )
  const facets = await q.query<{ band: string; n: number }>('SELECT band, count(*)::int AS n FROM app_personas GROUP BY band')
  return { items: await toPersonas(q, rows), total: n, page, pageSize, counts: facetCounts(facets, { band: f.band }) }
}

export async function customerDetail(ctx: Ctx, id: string): Promise<AppMigrationCustomer> {
  const [u] = await ctx.db.query<UserRow>('SELECT * FROM users WHERE id = $1', [id])
  if (!u) throw notFound('No such customer')
  const { params } = await getMigrationParams(ctx.db)
  await refreshPersona(ctx.db, u, params)
  const [row] = await ctx.db.query<PersonaRow>('SELECT * FROM app_personas WHERE user_id = $1', [id])
  const [persona] = await toPersonas(ctx.db, [row])
  const nudges = await toNudges(ctx.db, await ctx.db.query<NudgeRow>(`${NUDGE_SELECT} WHERE n.user_id = $1 ORDER BY n.created_at DESC LIMIT 50`, [id]))
  const ussd = await ctx.db.query<{ id: string; category: UssdCategory; biller: string | null; amount_cents: string; at: Date; source: 'gateway' | 'portal' }>(
    'SELECT id, category, biller, amount_cents, at, source FROM ussd_events WHERE user_id = $1 ORDER BY at DESC LIMIT 50', [id],
  )
  const events: UssdEvent[] = ussd.map((e) => ({ id: e.id, category: e.category, biller: e.biller, amount: fromCents(Number(e.amount_cents)), at: iso(e.at), source: e.source }))
  return { persona, nudges, ussd: events }
}

const rate = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null)

export async function migrationSummary(ctx: Ctx, now = Date.now()): Promise<AppMigrationSummary> {
  const q = ctx.db
  const { mode, version } = await getMigrationParams(q)
  const since = new Date(now - 30 * DAY)
  const bands = await q.query<{ band: PropensityBand; holdout: boolean; ussd: boolean; n: number }>(
    'SELECT band, holdout, ussd_count > 0 AS ussd, count(*)::int AS n FROM app_personas GROUP BY band, holdout, ussd_count > 0',
  )
  const byBand: Record<PropensityBand, number> = { high: 0, medium: 0, low: 0 }
  let total = 0
  let ussdUsers = 0
  let holdout = 0
  for (const b of bands) {
    byBand[b.band] += b.n
    total += b.n
    if (b.ussd) ussdUsers += b.n
    if (b.holdout) holdout += b.n
  }
  const nudgeRows = await q.query<{ channel: NudgeChannel; stage: NudgeStage; shadow: boolean; opened: boolean; converted: boolean; n: number }>(
    `SELECT channel, stage, shadow, opened_at IS NOT NULL AS opened, converted_at IS NOT NULL AS converted, count(*)::int AS n FROM app_nudges WHERE created_at >= $1
     GROUP BY channel, stage, shadow, opened_at IS NOT NULL, converted_at IS NOT NULL`,
    [since],
  )
  const byChannel: Record<NudgeChannel, number> = { inapp: 0, push: 0, sms: 0 }
  const byStage: Record<NudgeStage, number> = { offer: 0, reminder: 0, alternative: 0 }
  let sent = 0, shadow = 0, opened = 0, converted = 0
  for (const r of nudgeRows) {
    if (r.shadow) { shadow += r.n; continue }
    sent += r.n
    byChannel[r.channel] += r.n
    byStage[r.stage] += r.n
    if (r.opened) opened += r.n
    if (r.converted) converted += r.n
  }
  const uplift = await q.query<{ holdout: boolean; customers: number; in_app: number }>(
    `SELECT p.holdout, count(*)::int AS customers,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM transactions t WHERE t.from_user_id = p.user_id AND t.channel = 'app' AND t.kind = ANY($2) AND t.created_at >= $1))::int AS in_app
     FROM app_personas p WHERE p.ussd_count > 0 GROUP BY p.holdout`,
    [since, PAYMENT_KINDS],
  )
  const t = uplift.find((r) => !r.holdout) ?? { customers: 0, in_app: 0 }
  const h = uplift.find((r) => r.holdout) ?? { customers: 0, in_app: 0 }
  const tRate = rate(t.in_app, t.customers)
  const hRate = rate(h.in_app, h.customers)
  const weekStart = (ms: number) => {
    const d = new Date(ms + 2 * HOUR)
    d.setUTCHours(0, 0, 0, 0)
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
    return d.getTime() - 2 * HOUR
  }
  const first = weekStart(now) - 7 * 7 * DAY
  const appWeeks = await q.query<{ w: number; n: number }>(
    `SELECT floor(extract(epoch FROM (created_at - $1::timestamptz)) / 604800)::int AS w, count(*)::int AS n FROM transactions
     WHERE created_at >= $1 AND channel = 'app' AND kind = ANY($2) GROUP BY 1`,
    [new Date(first), PAYMENT_KINDS],
  )
  const ussdWeeks = await q.query<{ w: number; n: number }>(
    `SELECT floor(extract(epoch FROM (at - $1::timestamptz)) / 604800)::int AS w, count(*)::int AS n FROM ussd_events WHERE at >= $1 AND category <> 'balance' GROUP BY 1`,
    [new Date(first)],
  )
  const adoption = Array.from({ length: 8 }, (_, i) => {
    const app = appWeeks.find((r) => r.w === i)?.n ?? 0
    const ussd = ussdWeeks.find((r) => r.w === i)?.n ?? 0
    return { week: new Date(first + i * 7 * DAY + 2 * HOUR).toISOString().slice(0, 10), app, ussd, appShare: rate(app, app + ussd) }
  })
  const [active] = await q.query<{ wallets: number; app: number }>(
    `SELECT (SELECT count(DISTINCT x) FROM (SELECT from_user_id AS x FROM transactions WHERE created_at >= $1 AND kind = ANY($2) UNION SELECT user_id FROM ussd_events WHERE at >= $1 AND user_id IS NOT NULL) s)::int AS wallets,
            (SELECT count(DISTINCT from_user_id) FROM transactions t JOIN users u ON u.id = t.from_user_id WHERE t.created_at >= $1 AND t.channel = 'app' AND t.kind = ANY($2) AND u.role = 'customer')::int AS app`,
    [since, PAYMENT_KINDS],
  )
  const [rw] = await q.query<{ n: number; spent: string }>(`SELECT count(*)::int AS n, COALESCE(sum(amount_cents), 0)::bigint AS spent FROM app_rewards WHERE status IN ('paid', 'pending', 'delivered')`)
  const campaigns = await listCampaigns(q)
  return {
    mode, version,
    customers: { total, ussdUsers, holdout, byBand },
    nudges: { total: sent, shadow, opened, converted, conversionRate: rate(converted, sent), byChannel, byStage },
    uplift: { treated: { customers: t.customers, inApp: t.in_app, rate: tRate }, holdout: { customers: h.customers, inApp: h.in_app, rate: hRate }, points: tRate !== null && hRate !== null ? Math.round((tRate - hRate) * 10) / 10 : null },
    adoption,
    activeWallets: active.wallets,
    activeAppUsers: active.app,
    rewards: { count: rw.n, spent: fromCents(Number(rw.spent)), budget: campaigns.filter((c) => c.enabled).reduce((a, c) => a + c.budget, 0) },
    campaigns,
  }
}

export async function getMigrationSettings(q: Queryable): Promise<AppMigrationSettings> {
  const { mode, version, params } = await getMigrationParams(q)
  return { mode, version, params: params as unknown as Record<string, number>, linkBase: (await getSetting<string>(q, 'app_migration_link_base')) ?? '' }
}

export async function setMigrationSettings(q: Queryable, body: { mode: AppMigrationSettings['mode']; params: Record<string, number>; note: string; linkBase: string }, by: string): Promise<AppMigrationSettings> {
  const link = body.linkBase.trim()
  if (link && !/^https?:\/\/[^\s]+$/.test(link)) throw validation('The link address starts with https://')
  if ((body.params.mediumAt ?? 0) > (body.params.highAt ?? 100)) throw new AppError('VALIDATION', 'Medium must start below High')
  await setModel(q, 'app_migration', body, by)
  await setSetting(q, 'app_migration_link_base', link)
  return getMigrationSettings(q)
}
