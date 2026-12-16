// Loyalty programme (EcoCash Rewards). Contract: shared/api.ts "Loyalty programme". Points are earned on payments
// (hooked into every ledger transfer, ctx.ledger in context.ts), boosted by tier, with a daily cap on sending money;
// bonus points for milestones; extra points from merchant-funded offers. Redeemed for cash into the wallet, airtime
// or bundles. Points expire after the portal-set months (oldest first). Settings: app_settings 'loyalty' (portal).
import type {
  LoyaltyEarnKind, LoyaltyEntry, LoyaltyMilestone, LoyaltyOffer, LoyaltyOfferBody, LoyaltyReward, LoyaltySettings, LoyaltySummary, LoyaltyTier, RewardsHome,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import type { TransactionRow } from '../ecocash/index'
import { AppError, conflict, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents } from '../lib/money'
import { iso } from '../lib/time'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { getUsers, toPublicUser, type UserRow } from './users'

export const DEFAULT_LOYALTY: LoyaltySettings = {
  enabled: true,
  rates: { merchant: 1, tap: 1, qr: 1, bill: 1, service: 1, ecosure: 2, send: 0.5 },
  sendDailyCap: 20,
  minPayment: 5,
  milestones: { first_ecosure: 200, loan_on_time: 100, active_month: 50 },
  tiers: [
    { key: 'bronze', name: { en: 'Bronze', st: 'Boronse' }, minPoints: 0, boostPercent: 0 },
    { key: 'silver', name: { en: 'Silver', st: 'Silevera' }, minPoints: 1000, boostPercent: 25 },
    { key: 'gold', name: { en: 'Gold', st: 'Khauta' }, minPoints: 5000, boostPercent: 50 },
  ],
  rewards: [
    { id: 'cash-10', kind: 'cash', name: { en: 'M10 into your wallet', st: 'M10 sepacheng sa hau' }, points: 1000, amount: 10 },
    { id: 'airtime-5', kind: 'airtime', name: { en: 'M5 airtime', st: 'Airtime ea M5' }, points: 450, amount: 5 },
    { id: 'bundle-w1gb', kind: 'bundle', name: { en: '1 GB day data', st: 'Data ea 1 GB ea letsatsi' }, points: 2500, amount: 20, bundleCode: 'TBC-DATA-DAY-1GB' },
  ],
  expiryMonths: 12,
}

/** Payments that earn, mapped to the rate that applies (paying a request or an Mpho counts as sending). */
const EARNS: Partial<Record<TransactionRow['kind'], LoyaltyEarnKind>> = {
  merchant: 'merchant', tap: 'tap', qr: 'qr', bill: 'bill', service: 'service', ecosure: 'ecosure', send: 'send', request: 'send', mpho: 'send', market: 'merchant',
}
/** Paid transactions in a month that earn the active-month bonus. */
const ACTIVE_MONTH_PAYMENTS = 5

export async function getLoyaltySettings(q: Queryable): Promise<LoyaltySettings> {
  const s = await getSetting<Partial<LoyaltySettings>>(q, 'loyalty')
  // Invited friends are rewarded by Share & earn (services/referrals.ts) now, not by a milestone.
  const { friend_joined: _old, ...stored } = (s?.milestones ?? {}) as Partial<Record<LoyaltyMilestone | 'friend_joined', number>>
  return { ...DEFAULT_LOYALTY, ...(s ?? {}), rates: { ...DEFAULT_LOYALTY.rates, ...(s?.rates ?? {}) }, milestones: { ...DEFAULT_LOYALTY.milestones, ...stored } }
}

export async function setLoyaltySettings(q: Queryable, s: LoyaltySettings): Promise<LoyaltySettings> {
  if (!s.tiers.length || s.tiers[0].minPoints !== 0) throw validation('The first tier must start at 0 points')
  for (let i = 1; i < s.tiers.length; i++) if (s.tiers[i].minPoints <= s.tiers[i - 1].minPoints) throw validation('Each tier needs more points than the one before')
  const ids = new Set<string>()
  for (const r of s.rewards) {
    if (ids.has(r.id)) throw validation(`Reward ${r.id} is listed twice`)
    ids.add(r.id)
    if ((r.kind === 'cash' || r.kind === 'airtime') && !(Number(r.amount) > 0)) throw validation(`${r.name.en} needs an amount`)
    if (r.kind === 'bundle' && !r.bundleCode) throw validation(`${r.name.en} needs a bundle code`)
  }
  await setSetting(q, 'loyalty', s)
  return getLoyaltySettings(q)
}

// ---------- balances and tiers ----------

async function balances(q: Queryable, userId: string): Promise<{ points: number; earned12m: number; expiringSoon: number }> {
  const [r] = await q.query<{ points: number; earned: number; soon_pos: number; neg: number }>(
    `SELECT COALESCE(sum(points), 0)::int AS points,
       COALESCE(sum(points) FILTER (WHERE points > 0 AND kind <> 'adjust' AND created_at > now() - interval '12 months'), 0)::int AS earned,
       COALESCE(sum(points) FILTER (WHERE points > 0 AND expires_at IS NOT NULL AND expires_at <= now() + interval '30 days'), 0)::int AS soon_pos,
       COALESCE(-sum(points) FILTER (WHERE points < 0), 0)::int AS neg
     FROM loyalty_entries WHERE user_id = $1`,
    [userId],
  )
  // Oldest points are used first, so what expires soon is what's left of them after redemptions and expiry.
  return { points: r.points, earned12m: r.earned, expiringSoon: Math.max(0, r.soon_pos - r.neg) }
}

export function tierFor(tiers: LoyaltyTier[], earned12m: number): LoyaltyTier {
  return [...tiers].reverse().find((t) => earned12m >= t.minPoints) ?? tiers[0]
}

export async function addEntry(q: Queryable, e: { userId: string; kind: LoyaltyEntry['kind']; points: number; label: string; transactionId?: string; offerId?: string; milestoneKey?: string }, expiryMonths: number): Promise<boolean> {
  if (!e.points) return false
  const rows = await q.query(
    `INSERT INTO loyalty_entries (id, user_id, kind, points, label, transaction_id, offer_id, milestone_key, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $4 > 0 AND $9::int > 0 THEN now() + make_interval(months => $9::int) END)
     ON CONFLICT (user_id, milestone_key) DO NOTHING RETURNING id`,
    [newId(), e.userId, e.kind, e.points, e.label.slice(0, 120), e.transactionId ?? null, e.offerId ?? null, e.milestoneKey ?? null, expiryMonths],
  )
  return rows.length > 0
}

// ---------- earning ----------

/** Points for a payment that just went through (inside its database transaction). */
export async function earnForTransfer(q: Queryable, tx: TransactionRow): Promise<void> {
  const rateKind = EARNS[tx.kind]
  if (!rateKind || !tx.from_user_id) return
  const s = await getLoyaltySettings(q)
  if (!s.enabled) return
  const [payer] = await q.query<{ role: string; kind: string }>('SELECT role, kind FROM users WHERE id = $1', [tx.from_user_id])
  if (!payer || payer.kind !== 'person' || payer.role !== 'customer') return
  const maloti = Number(tx.amount_cents) / 100
  if (maloti < s.minPayment) return
  const { earned12m } = await balances(q, tx.from_user_id)
  const tier = tierFor(s.tiers, earned12m)
  let points = Math.floor(maloti * (s.rates[rateKind] ?? 0) * (1 + tier.boostPercent / 100))
  if (rateKind === 'send' && points > 0) {
    const [today] = await q.query<{ n: number }>(
      `SELECT COALESCE(sum(e.points), 0)::int AS n FROM loyalty_entries e JOIN transactions t ON t.id = e.transaction_id
       WHERE e.user_id = $1 AND e.kind = 'earn' AND t.kind IN ('send', 'request', 'mpho')
         AND ((e.created_at AT TIME ZONE 'UTC') + interval '2 hours')::date = ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date`,
      [tx.from_user_id],
    )
    points = Math.max(0, Math.min(points, s.sendDailyCap - today.n))
  }
  const label = tx.label || `${rateKind === 'send' ? 'Sent' : 'Paid'} ${formatM(Number(tx.amount_cents))}`
  await addEntry(q, { userId: tx.from_user_id, kind: 'earn', points, label, transactionId: tx.id }, s.expiryMonths)

  // A merchant's offer: extra points, paid for by the merchant, until its budget is used.
  if (tx.to_user_id && (rateKind === 'merchant' || rateKind === 'tap' || rateKind === 'qr')) {
    const [offer] = await q.query<{ id: string; extra_rate: string; budget_points: number; given_points: number; title: { en: string } }>(
      `SELECT id, extra_rate, budget_points, given_points, title FROM loyalty_offers
       WHERE merchant_id = $1 AND ended_at IS NULL AND starts_at <= now() AND ends_at > now() AND given_points < budget_points
       ORDER BY created_at LIMIT 1 FOR UPDATE`,
      [tx.to_user_id],
    )
    if (offer) {
      const extra = Math.min(Math.floor(maloti * Number(offer.extra_rate)), offer.budget_points - offer.given_points)
      if (extra > 0 && (await addEntry(q, { userId: tx.from_user_id, kind: 'offer', points: extra, label: offer.title.en, transactionId: tx.id, offerId: offer.id }, s.expiryMonths))) {
        await q.query('UPDATE loyalty_offers SET given_points = given_points + $2 WHERE id = $1', [offer.id, extra])
      }
    }
  }

  if (tx.kind === 'ecosure') await awardMilestone(q, tx.from_user_id, 'first_ecosure', 'first_ecosure', s)
  const [month] = await q.query<{ n: number; key: string }>(
    `SELECT count(*)::int AS n, to_char((now() AT TIME ZONE 'UTC') + interval '2 hours', 'YYYY-MM') AS key FROM transactions
     WHERE from_user_id = $1 AND kind = ANY($2) AND date_trunc('month', (created_at AT TIME ZONE 'UTC') + interval '2 hours') = date_trunc('month', (now() AT TIME ZONE 'UTC') + interval '2 hours')`,
    [tx.from_user_id, Object.keys(EARNS)],
  )
  if (month.n >= ACTIVE_MONTH_PAYMENTS) await awardMilestone(q, tx.from_user_id, 'active_month', `active_month:${month.key}`, s)
}

const MILESTONE_LABEL: Record<LoyaltyMilestone, string> = {
  first_ecosure: 'First EcoSure cover',
  loan_on_time: 'Loan repaid on time',
  active_month: 'Active this month',
}

/** Bonus points, once per key. */
export async function awardMilestone(q: Queryable, userId: string, milestone: LoyaltyMilestone, key: string, settings?: LoyaltySettings): Promise<boolean> {
  const s = settings ?? (await getLoyaltySettings(q))
  if (!s.enabled || !(s.milestones[milestone] > 0)) return false
  return addEntry(q, { userId, kind: 'bonus', points: s.milestones[milestone], label: MILESTONE_LABEL[milestone], milestoneKey: key }, s.expiryMonths)
}

// ---------- the member's view ----------

async function offersNow(q: Queryable): Promise<LoyaltyOffer[]> {
  return toOffers(q, await q.query<OfferRow>(`SELECT * FROM loyalty_offers WHERE ended_at IS NULL AND starts_at <= now() AND ends_at > now() AND given_points < budget_points ORDER BY ends_at`))
}

export async function rewardsHome(q: Queryable, me: UserRow): Promise<RewardsHome> {
  const s = await getLoyaltySettings(q)
  const b = await balances(q, me.id)
  const tier = tierFor(s.tiers, b.earned12m)
  const nextTier = s.tiers.find((t) => t.minPoints > b.earned12m) ?? null
  const history = await q.query<{ id: string; kind: LoyaltyEntry['kind']; points: number; label: string; created_at: Date }>(
    'SELECT id, kind, points, label, created_at FROM loyalty_entries WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30',
    [me.id],
  )
  return {
    enabled: s.enabled,
    points: b.points,
    tier,
    next: nextTier ? { tier: nextTier, pointsNeeded: nextTier.minPoints - b.earned12m } : null,
    earned12m: b.earned12m,
    expiringSoon: b.expiringSoon,
    rates: s.rates,
    milestones: s.milestones,
    rewards: s.rewards,
    offers: s.enabled ? await offersNow(q) : [],
    history: history.map((h) => ({ id: h.id, kind: h.kind, points: h.points, label: h.label, at: iso(h.created_at) })),
  }
}

// ---------- redeeming ----------

export async function redeem(ctx: Ctx, me: UserRow, body: { rewardId: string; pin: string; clientId: string }): Promise<RewardsHome> {
  const [dup] = await ctx.db.query('SELECT 1 FROM loyalty_redemptions WHERE user_id = $1 AND client_id = $2', [me.id, body.clientId])
  if (dup) return rewardsHome(ctx.db, me)
  const s = await getLoyaltySettings(ctx.db)
  if (!s.enabled) throw new AppError('FORBIDDEN', 'EcoCash Rewards isn’t available right now')
  const reward = s.rewards.find((r) => r.id === body.rewardId)
  if (!reward) throw notFound('No such reward')
  const { points } = await balances(ctx.db, me.id)
  if (points < reward.points) throw validation(`You need ${reward.points.toLocaleString('en')} points for this; you have ${points.toLocaleString('en')}`)
  await checkPin(ctx.db, me, body.pin)
  const reference = `RW${randomDigits(10)}`
  await ctx.tx(async (q, out) => {
    // Checked again inside the transaction, with this member's entries locked by the insert.
    const [now] = await q.query<{ points: number }>('SELECT COALESCE(sum(points), 0)::int AS points FROM loyalty_entries WHERE user_id = $1', [me.id])
    if (now.points < reward.points) throw conflict('Not enough points')
    await q.query('INSERT INTO loyalty_redemptions (id, user_id, client_id, reward, points, reference) VALUES ($1, $2, $3, $4, $5, $6)', [newId(), me.id, body.clientId, JSON.stringify(reward), reward.points, reference])
    await addEntry(q, { userId: me.id, kind: 'redeem', points: -reward.points, label: reward.name.en }, 0)
    await deliver(ctx, q, out, me, reward, reference)
  })
  return rewardsHome(ctx.db, me)
}

/** Inside the redemption's transaction: if the reward can't be delivered, the points come back (rollback). */
async function deliver(ctx: Ctx, q: Queryable, out: Parameters<Parameters<Ctx['tx']>[0]>[1], me: UserRow, r: LoyaltyReward, reference: string) {
  const amountCents = Math.round(Number(r.amount ?? 0) * 100)
  if (r.kind === 'cash') {
    const result = await ctx.ledger.transfer(q, { kind: 'loyalty', fromUserId: null, toUserId: me.id, amountCents, label: `EcoCash Rewards · ${r.name.en}` })
    for (const [uid, cents] of result.balances) out.balance(uid, cents)
    return
  }
  const number = (me.msisdn ?? '').replace(/^\+266/, '')
  if (r.kind === 'airtime') {
    await ctx.services.execute({ code: 'AIRTIME', executor: 'airtime', amountCents, values: { number, amount: String(r.amount) }, reference })
  } else {
    await ctx.services.execute({ code: 'BUNDLE', executor: 'bundle', amountCents, values: { number, bundle: r.bundleCode ?? '' }, reference })
  }
  out.notify({ userIds: [me.id], category: 'money', title: 'EcoCash Rewards', body: `${r.name.en} is on its way to your phone (reference ${reference}).` })
}

// ---------- expiry ----------

/** Expires points older than the setting, oldest first (what redemptions and earlier expiry haven't used). */
export async function expirePoints(q: Queryable): Promise<number> {
  const rows = await q.query<{ user_id: string; expire: number }>(
    `SELECT user_id, (COALESCE(sum(points) FILTER (WHERE points > 0 AND expires_at <= now()), 0) + COALESCE(sum(points) FILTER (WHERE points < 0), 0))::int AS expire
     FROM loyalty_entries GROUP BY user_id`,
  )
  let n = 0
  for (const r of rows) {
    if (r.expire <= 0) continue
    await q.query(`INSERT INTO loyalty_entries (id, user_id, kind, points, label) VALUES ($1, $2, 'expire', $3, 'Points expired')`, [newId(), r.user_id, -r.expire])
    n++
  }
  return n
}

export function createLoyaltySweeper(ctx: Ctx, everyMs = 6 * 3600_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => expirePoints(ctx.db).catch((err) => ctx.log.warn({ err: (err as Error).message }, 'points expiry failed'))
  return {
    run,
    start() {
      if (timer) return
      timer = setInterval(() => void run(), everyMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}

// ---------- portal ----------

interface OfferRow { id: string; merchant_id: string; title: LoyaltyOffer['title']; extra_rate: string; starts_at: Date; ends_at: Date; budget_points: number; given_points: number; ended_at: Date | null }

async function toOffers(q: Queryable, rows: OfferRow[]): Promise<LoyaltyOffer[]> {
  const users = await getUsers(q, rows.map((r) => r.merchant_id))
  const now = Date.now()
  return rows.map((r) => ({
    id: r.id,
    merchant: toPublicUser(users.get(r.merchant_id)!),
    title: r.title,
    extraRate: Number(r.extra_rate),
    startsAt: iso(r.starts_at),
    endsAt: iso(r.ends_at),
    budgetPoints: r.budget_points,
    givenPoints: r.given_points,
    active: !r.ended_at && new Date(r.starts_at).getTime() <= now && new Date(r.ends_at).getTime() > now && r.given_points < r.budget_points,
  }))
}

export async function listOffers(q: Queryable): Promise<LoyaltyOffer[]> {
  return toOffers(q, await q.query<OfferRow>('SELECT * FROM loyalty_offers ORDER BY created_at DESC LIMIT 100'))
}

export async function createOffer(q: Queryable, b: LoyaltyOfferBody): Promise<LoyaltyOffer> {
  const [m] = await q.query<{ role: string }>(`SELECT role FROM users WHERE id = $1 AND kind = 'person'`, [b.merchantId])
  if (!m || m.role !== 'merchant') throw validation('Offers are for merchants')
  const id = newId()
  await q.query(
    'INSERT INTO loyalty_offers (id, merchant_id, title, extra_rate, starts_at, ends_at, budget_points) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, b.merchantId, JSON.stringify(b.title), b.extraRate, b.startsAt, b.endsAt, b.budgetPoints],
  )
  return (await toOffers(q, await q.query<OfferRow>('SELECT * FROM loyalty_offers WHERE id = $1', [id])))[0]
}

export async function endOffer(q: Queryable, id: string): Promise<void> {
  const r = await q.query('UPDATE loyalty_offers SET ended_at = now() WHERE id = $1 AND ended_at IS NULL RETURNING id', [id])
  if (!r.length) throw notFound('Open offer not found')
}

export async function loyaltySummary(q: Queryable): Promise<LoyaltySummary> {
  const s = await getLoyaltySettings(q)
  const [t] = await q.query<{ members: number; outstanding: number; earned: number; redeemed: number }>(
    `SELECT count(DISTINCT user_id)::int AS members, COALESCE(sum(points), 0)::int AS outstanding,
       COALESCE(sum(points) FILTER (WHERE points > 0 AND created_at > now() - interval '30 days'), 0)::int AS earned,
       COALESCE(-sum(points) FILTER (WHERE kind = 'redeem' AND created_at > now() - interval '30 days'), 0)::int AS redeemed
     FROM loyalty_entries`,
  )
  const cash = s.rewards.find((r) => r.kind === 'cash')
  const perPoint = cash && cash.points > 0 ? Number(cash.amount ?? 0) / cash.points : 0
  const earned = await q.query<{ user_id: string; earned: number }>(
    `SELECT user_id, COALESCE(sum(points) FILTER (WHERE points > 0 AND kind <> 'adjust' AND created_at > now() - interval '12 months'), 0)::int AS earned FROM loyalty_entries GROUP BY user_id`,
  )
  const byTier = s.tiers.map((tier) => ({ key: tier.key, name: tier.name.en, members: earned.filter((e) => tierFor(s.tiers, e.earned).key === tier.key).length }))
  return { members: t.members, pointsOutstanding: t.outstanding, liability: fromCents(Math.round(t.outstanding * perPoint * 100)), earned30d: t.earned, redeemed30d: t.redeemed, byTier }
}
