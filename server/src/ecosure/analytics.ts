// Portal › EcoSure › Overview: EcoSure's own numbers, for admins, support and EcoSure staff. Periods are the last
// `days` Maseru days and the `days` before them.
import { ECOSURE_GRACE_DAYS, type EcoSureAnalytics, type PerfPair } from '../../../shared/api'
import type { Queryable } from '../db/index'
import { fromCents } from '../lib/money'

/** Maseru calendar day of a timestamp, whatever the database session's time zone. */
const DAY = (col: string) => `((${col} AT TIME ZONE 'UTC') + interval '2 hours')::date`
const TODAY = `((now() AT TIME ZONE 'UTC') + interval '2 hours')::date`
const CUR = (col: string) => `${DAY(col)} > ${TODAY} - $1::int`
const PREV = (col: string) => `${DAY(col)} > ${TODAY} - 2 * $1::int AND ${DAY(col)} <= ${TODAY} - $1::int`
const pair = (c: unknown, p: unknown): PerfPair => ({ current: Number(c ?? 0), previous: Number(p ?? 0) })
const money = (c: unknown, p: unknown): PerfPair => ({ current: fromCents(Number(c ?? 0)), previous: fromCents(Number(p ?? 0)) })
const count = (col: string, extra = 'true') =>
  `count(*) FILTER (WHERE ${extra} AND ${CUR(col)})::int AS cur, count(*) FILTER (WHERE ${extra} AND ${PREV(col)})::int AS prev`

export async function ecosureAnalytics(q: Queryable, days: number): Promise<EcoSureAnalytics> {
  const P = [days]
  const [status] = await q.query<{ active: number; grace: number; lapsed: number; sponsored: number }>(
    `SELECT count(*) FILTER (WHERE p.paid_until >= ${TODAY})::int AS active,
       count(*) FILTER (WHERE p.paid_until < ${TODAY} AND p.paid_until + ${ECOSURE_GRACE_DAYS} >= ${TODAY})::int AS grace,
       count(*) FILTER (WHERE p.paid_until + ${ECOSURE_GRACE_DAYS} < ${TODAY})::int AS lapsed,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ecosure_sponsorships s WHERE s.policy_id = p.id AND s.status = 'active'))::int AS sponsored
     FROM ecosure_policies p WHERE p.cancelled_at IS NULL`,
  )
  const [sold] = await q.query<{ cur: number; prev: number }>(`SELECT ${count('created_at')} FROM ecosure_policies`, P)
  const byPackage = await q.query<{ name: string; family: number; single: number }>(
    `SELECT pr.name, count(*) FILTER (WHERE p.cover = 'family')::int AS family, count(*) FILTER (WHERE p.cover = 'single')::int AS single
     FROM ecosure_policies p JOIN ecosure_products pr ON pr.code = p.product_code
     WHERE p.cancelled_at IS NULL AND p.paid_until + ${ECOSURE_GRACE_DAYS} >= ${TODAY} GROUP BY pr.name, pr.sort ORDER BY pr.sort`,
  )

  const [prem] = await q.query<{ cur: number; prev: number; n: number; n_prev: number }>(
    `SELECT COALESCE(sum(amount_cents) FILTER (WHERE ${CUR('created_at')}), 0) AS cur, COALESCE(sum(amount_cents) FILTER (WHERE ${PREV('created_at')}), 0) AS prev,
       count(*) FILTER (WHERE ${CUR('created_at')})::int AS n, count(*) FILTER (WHERE ${PREV('created_at')})::int AS n_prev
     FROM ecosure_payments`,
    P,
  )
  const premDays = await q.query<{ day: string; cents: number }>(
    `SELECT ${DAY('created_at')}::text AS day, sum(amount_cents) AS cents FROM ecosure_payments WHERE ${CUR('created_at')} GROUP BY 1 ORDER BY 1`,
    P,
  )

  const [claims] = await q.query<{
    sub: number; sub_prev: number; open: number; ok: number; ok_prev: number; no: number; no_prev: number; paid: number; paid_prev: number; avg_days: number | null
  }>(
    `SELECT count(*) FILTER (WHERE ${CUR('created_at')})::int AS sub, count(*) FILTER (WHERE ${PREV('created_at')})::int AS sub_prev,
       count(*) FILTER (WHERE status IN ('submitted', 'documents_verified', 'under_assessment'))::int AS open,
       count(*) FILTER (WHERE status = 'approved' AND ${CUR('decided_at')})::int AS ok, count(*) FILTER (WHERE status = 'approved' AND ${PREV('decided_at')})::int AS ok_prev,
       count(*) FILTER (WHERE status = 'rejected' AND ${CUR('decided_at')})::int AS no, count(*) FILTER (WHERE status = 'rejected' AND ${PREV('decided_at')})::int AS no_prev,
       COALESCE(sum(payout_cents) FILTER (WHERE status = 'approved' AND ${CUR('decided_at')}), 0) AS paid,
       COALESCE(sum(payout_cents) FILTER (WHERE status = 'approved' AND ${PREV('decided_at')}), 0) AS paid_prev,
       avg(extract(epoch FROM decided_at - created_at) / 86400) FILTER (WHERE decided_at IS NOT NULL AND ${CUR('decided_at')}) AS avg_days
     FROM ecosure_claims`,
    P,
  )
  const checks = await q.query<{ outcome: 'clear' | 'review' | 'concern'; n: number }>(
    `SELECT k.outcome, count(*)::int AS n FROM ecosure_claim_checks k JOIN ecosure_claims c ON c.id = k.claim_id
     WHERE NOT k.shadow AND k.outcome IS NOT NULL AND ${CUR('c.created_at')} GROUP BY k.outcome`,
    P,
  )

  const [quotes] = await q.query<{ cur: number; prev: number; priced: number; priced_prev: number; bought: number }>(
    `SELECT ${count('created_at')},
       count(*) FILTER (WHERE status <> 'submitted' AND ${CUR('created_at')})::int AS priced,
       count(*) FILTER (WHERE status <> 'submitted' AND ${PREV('created_at')})::int AS priced_prev,
       count(*) FILTER (WHERE status = 'accepted' AND ${CUR('created_at')})::int AS bought
     FROM ecosure_quotes`,
    P,
  )

  // A reminder "worked" when the policy has since been paid past the date it was about.
  const stages = await q.query<{ stage: EcoSureAnalytics['lapse']['byStage'][number]['stage']; sent: number; paid: number; prev: number }>(
    `SELECT n.stage, count(*) FILTER (WHERE ${CUR('n.created_at')})::int AS sent,
       count(*) FILTER (WHERE ${CUR('n.created_at')} AND p.paid_until > n.paid_until)::int AS paid,
       count(*) FILTER (WHERE ${PREV('n.created_at')})::int AS prev
     FROM ecosure_lapse_nudges n JOIN ecosure_policies p ON p.id = n.policy_id WHERE NOT n.shadow GROUP BY n.stage`,
    P,
  )
  const sent = stages.reduce((a, r) => a + r.sent, 0)
  const paidAfter = stages.reduce((a, r) => a + r.paid, 0)

  const [app] = await q.query<{ active: number; downloads: number | null }>(
    `SELECT (SELECT count(DISTINCT user_id)::int FROM app_activity_daily WHERE app = 'ecosure' AND day > ${TODAY} - $1::int) AS active,
       (SELECT sum(downloads)::int FROM store_daily WHERE app = 'ecosure' AND day > ${TODAY} - $1::int) AS downloads`,
    P,
  )

  return {
    days,
    policies: { active: status.active, grace: status.grace, lapsed: status.lapsed, sold: pair(sold.cur, sold.prev), byPackage, sponsored: status.sponsored },
    premiums: { collected: money(prem.cur, prem.prev), payments: pair(prem.n, prem.n_prev), perDay: premDays.map((r) => ({ day: r.day, amount: fromCents(Number(r.cents)) })) },
    claims: {
      submitted: pair(claims.sub, claims.sub_prev),
      open: claims.open,
      approved: pair(claims.ok, claims.ok_prev),
      rejected: pair(claims.no, claims.no_prev),
      paidOut: money(claims.paid, claims.paid_prev),
      avgDaysToDecision: claims.avg_days != null ? Math.round(Number(claims.avg_days) * 10) / 10 : null,
      checks: { clear: 0, review: 0, concern: 0, ...Object.fromEntries(checks.map((c) => [c.outcome, c.n])) },
    },
    quotes: { requested: pair(quotes.cur, quotes.prev), priced: pair(quotes.priced, quotes.priced_prev), bought: quotes.bought },
    lapse: {
      reminders: pair(sent, stages.reduce((a, r) => a + r.prev, 0)),
      paidAfter,
      saveRate: sent ? Math.round((paidAfter / sent) * 1000) / 1000 : null,
      byStage: (['due_soon', 'grace', 'last_call', 'lapsed'] as const).map((stage) => {
        const r = stages.find((x) => x.stage === stage)
        return { stage, sent: r?.sent ?? 0, paidAfter: r?.paid ?? 0 }
      }),
    },
    app: { activeUsers: app.active, downloads: app.downloads },
  }
}
