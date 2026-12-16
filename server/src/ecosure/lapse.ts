// EcoSure lapse prevention (AI governance model lapse_prevention): keeps cover from lapsing unnoticed. Every hour it
// looks at funeral policies and messages whoever pays (the holder, or the sponsor who pays for them) in the EcoSure
// chat at four moments, each once per due date:
//   due_soon   daysBefore days before cover is paid until
//   grace      the first days after that date (still covered, in the grace period)
//   last_call  lastCallDays before the grace period ends
//   lapsed     the first days after it ends (how to restart)
// It never takes money: paying always needs the payer's PIN. In shadow mode the reminders are logged, not sent.
import { ECOSURE_GRACE_DAYS } from '../../../shared/api'
import type { Ctx } from '../context'
import { formatM } from '../lib/money'
import { getModel, logDecision } from '../services/ai'
import { addDays, firstName, formatDate, notify, todayMaseru } from './account'

type Stage = 'due_soon' | 'grace' | 'last_call' | 'lapsed'

/** How many days into a stage a reminder can still go out (if the server was down when it started). */
const LATE_DAYS = 3

interface Due {
  id: string
  number: string
  holder_id: string
  holder_name: string
  holder_balance: number
  product_name: string
  cover: 'family' | 'single'
  premium_cents: number
  paid_until: string
  sponsor_id: string | null
  sponsor_name: string | null
  sponsor_balance: number | null
}

/** Which reminder is due today for a policy paid until `paidUntil`, if any. */
export function stageFor(today: string, paidUntil: string, daysBefore: number, lastCallDays: number): Stage | null {
  const graceEnd = addDays(paidUntil, ECOSURE_GRACE_DAYS)
  const lastCall = addDays(graceEnd, -lastCallDays)
  const lapsedOn = addDays(graceEnd, 1)
  if (today >= lapsedOn) return today <= addDays(lapsedOn, LATE_DAYS) ? 'lapsed' : null
  if (today >= lastCall) return 'last_call'
  if (today > paidUntil) return today <= addDays(paidUntil, LATE_DAYS) ? 'grace' : null
  if (today >= addDays(paidUntil, -daysBefore)) return 'due_soon'
  return null
}

const coverName = (c: 'family' | 'single') => (c === 'family' ? 'Family' : 'Single')

/** The reminder text for the payer. Sponsors are told whose cover it is. */
export function reminderText(p: Due, stage: Stage, toSponsor: boolean): string {
  const premium = formatM(p.premium_cents)
  const graceEnd = addDays(p.paid_until, ECOSURE_GRACE_DAYS)
  const whose = toSponsor ? `${firstName(p.holder_name)}’s EcoSure cover ${p.number}, which you pay for,` : `Your EcoSure ${p.product_name} ${coverName(p.cover)} cover (${p.number})`
  const balance = toSponsor ? p.sponsor_balance ?? 0 : p.holder_balance
  const short = p.premium_cents - balance
  const how =
    short > 0
      ? ` Your wallet has ${formatM(balance)}: top up ${formatM(short)}${toSponsor ? '' : ', or ask a family member to pay it with policy number ' + p.number + ' in EcoSure › Payments'}.`
      : ' Pay it in EcoSure › Payments.'
  switch (stage) {
    case 'due_soon':
      return `${whose} is paid until ${formatDate(p.paid_until)}. Pay ${premium} by then to stay covered.${how}`
    case 'grace':
      return `${whose} wasn’t paid by ${formatDate(p.paid_until)}. It is still covered in the grace period until ${formatDate(graceEnd)}: pay ${premium} to keep it.${how}`
    case 'last_call':
      return `Last reminder: ${whose.startsWith('Your ') ? `your ${whose.slice(5)}` : whose} lapses after ${formatDate(graceEnd)} unless ${premium} is paid. Once it lapses, no claims can be made.${how}`
    case 'lapsed':
      return `${whose} has lapsed: it wasn’t paid by ${formatDate(graceEnd)}. To restart it, pay ${premium} in EcoSure › Payments. Waiting periods may apply again.`
  }
}

export async function sweepLapses(ctx: Ctx, today = todayMaseru()): Promise<{ sent: number; logged: number }> {
  const model = await getModel(ctx.db, 'lapse_prevention')
  if (model.mode === 'off') return { sent: 0, logged: 0 }
  const shadow = model.mode === 'shadow'
  const { daysBefore, lastCallDays } = model.params
  // Policies whose paid-up date is near: from daysBefore ahead to just past the lapse.
  const rows = await ctx.db.query<Due>(
    `SELECT p.id, p.number, p.holder_id, h.name AS holder_name, h.balance_cents AS holder_balance, pr.name AS product_name, p.cover,
       p.premium_cents, p.paid_until::text AS paid_until, sp.sponsor_id, COALESCE(s.business_name, s.name) AS sponsor_name, s.balance_cents AS sponsor_balance
     FROM ecosure_policies p JOIN ecosure_products pr ON pr.code = p.product_code JOIN users h ON h.id = p.holder_id
       LEFT JOIN ecosure_sponsorships sp ON sp.policy_id = p.id AND sp.status = 'active' LEFT JOIN users s ON s.id = sp.sponsor_id
     WHERE p.cancelled_at IS NULL AND pr.line = 'funeral'
       AND p.paid_until BETWEEN $1::date - ($3::int + $4::int + 1) AND $1::date + $2::int`,
    [today, daysBefore, ECOSURE_GRACE_DAYS, LATE_DAYS],
  )
  let sent = 0
  let logged = 0
  for (const p of rows) {
    const stage = stageFor(today, p.paid_until, daysBefore, lastCallDays)
    if (!stage) continue
    const payer = p.sponsor_id ?? p.holder_id
    await ctx.tx(async (q, out) => {
      const fresh = await q.query(
        `INSERT INTO ecosure_lapse_nudges (policy_id, stage, paid_until, sent_to, shadow) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING RETURNING policy_id`,
        [p.id, stage, p.paid_until, payer, shadow],
      )
      if (!fresh.length) return
      logged++
      const toSponsor = !!p.sponsor_id
      if (!shadow) {
        await notify(q, out, payer, reminderText(p, stage, toSponsor))
        // A sponsor pays, but the holder should know their cover is at risk near the end.
        if (toSponsor && (stage === 'last_call' || stage === 'lapsed')) {
          await notify(q, out, p.holder_id, `${reminderText(p, stage, false)} ${p.sponsor_name ?? 'Your sponsor'} usually pays it for you.`)
        }
        sent++
      }
      const short = Math.max(0, p.premium_cents - ((toSponsor ? p.sponsor_balance : p.holder_balance) ?? 0))
      await logDecision(q, {
        model: 'lapse_prevention', version: model.version, shadow, userId: p.holder_id, score: null, outcome: 'info',
        summary: `${p.number}: ${stage.replace('_', ' ')} reminder to the ${toSponsor ? 'sponsor' : 'holder'}${short ? ` (wallet ${formatM(short)} short)` : ''}`,
        amountCents: p.premium_cents,
      })
    })
  }
  return { sent, logged }
}

export function createLapseSweeper(ctx: Ctx, everyMs = 60 * 60_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweepLapses(ctx).catch((err) => ctx.log.warn({ err: (err as Error).message }, 'EcoSure lapse sweep failed'))
  return {
    run,
    start() {
      if (timer) return
      void run()
      timer = setInterval(() => void run(), everyMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
