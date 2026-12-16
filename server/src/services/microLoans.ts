// Micro loans (mini app). Contract: shared/api.ts "Micro loans". A lending partner (gateways/lender.ts) decides and
// funds each loan; we offer a limit from the borrower's wallet activity (AI governance "loan_score", explainable),
// take the application with consent and the PIN, pay the loan into the wallet, take repayments (and, if agreed,
// collect on the due date), and remind. One open loan at a time. Products and texts are portal settings (placeholders).
import type { AdminMicroLoan, LoanOffer, LoanProduct, LoanQuote, LoanSettings, LocalizedText, MicroLoan, Page } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, notFound, validation } from '../errors'
import type { LenderGateway } from '../gateways/lender'
import { newId } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import { getModel, logDecision } from './ai'
import { awardMilestone } from './loyalty'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { getUsers, toPublicUser, type UserRow } from './users'

// ---------- settings ----------

export const DEFAULT_LOAN_SETTINGS: LoanSettings = {
  enabled: true,
  partnerName: 'Lending partner (to be confirmed)',
  products: [
    { code: 'QUICK', name: { en: 'Quick loan', st: 'Kalimo e potlakileng' }, min: 50, max: 500, feePercent: 10, termDays: 14 },
    { code: 'MONTH', name: { en: 'Month loan', st: 'Kalimo ea khoeli' }, min: 100, max: 2000, feePercent: 15, termDays: 30 },
  ],
  minKycTier: 1,
  remindDaysBefore: 3,
  autoCollect: true,
  consentText: {
    en: 'To decide your loan, the lending partner receives a summary of your EcoCash activity: how long you have had your wallet, money coming in, how often you pay, your KYC level and your past loans. Your messages and contacts are never shared. On the due date, what you still owe is taken from your wallet.',
    st: 'Ho etsa qeto ka kalimo ea hau, molekane ea alimang o fumana kakaretso ea ts’ebeliso ea hau ea EcoCash: hore na u na le sepache nako e kae, chelete e kenang, hore na u lefa hangata hakae, boemo ba KYC le likalimo tsa hau tsa pele. Melaetsa le batho bao u ba tsebang ha ba arolelanoe. Ka letsatsi la ho lefa, seo u ntseng u se kolota se nkoa sepacheng sa hau.',
  },
}

export async function getLoanSettings(q: Queryable): Promise<LoanSettings> {
  const stored = await getSetting<Partial<LoanSettings>>(q, 'microLoans')
  return { ...DEFAULT_LOAN_SETTINGS, ...(stored ?? {}) }
}

export async function setLoanSettings(q: Queryable, s: LoanSettings): Promise<LoanSettings> {
  const codes = new Set<string>()
  for (const p of s.products) {
    if (codes.has(p.code)) throw validation(`Product code ${p.code} is used twice`)
    codes.add(p.code)
    if (!(p.min > 0) || p.max < p.min) throw validation(`${p.name.en}: the largest amount must be at least the smallest`)
  }
  await setSetting(q, 'microLoans', s)
  return getLoanSettings(q)
}

// ---------- the wallet activity score ----------

const MASERU_DAY = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

export interface WalletScore { score: number; limitCents: number; factors: string[]; walletAgeDays: number; inflow90dCents: number; payments90d: number; kycTier: number }

/** Points from wallet activity; every point comes with a reason a borrower understands. Never shown as a number. */
export async function scoreWallet(q: Queryable, user: UserRow, maxLimitCents: number): Promise<WalletScore> {
  const [a] = await q.query<{ age: number; inflow: number; payments: number }>(
    `SELECT extract(day FROM now() - u.created_at)::int AS age,
       COALESCE((SELECT sum(amount_cents) FROM transactions t WHERE t.to_user_id = u.id AND t.kind NOT IN ('loan') AND t.created_at > now() - interval '90 days'), 0) AS inflow,
       (SELECT count(*)::int FROM transactions t WHERE t.from_user_id = u.id AND t.kind NOT IN ('loan_repay', 'fee') AND t.created_at > now() - interval '90 days') AS payments
     FROM users u WHERE u.id = $1`,
    [user.id],
  )
  const [h] = await q.query<{ on_time: number; late: number }>(
    `SELECT count(*) FILTER (WHERE status = 'repaid' AND (repaid_at + interval '2 hours')::date <= due_date)::int AS on_time,
       count(*) FILTER (WHERE status = 'repaid' AND (repaid_at + interval '2 hours')::date > due_date)::int AS late
     FROM micro_loans WHERE user_id = $1`,
    [user.id],
  )
  const inflow = Number(a.inflow)
  const factors: string[] = []
  let score = 0
  const age = a.age
  const agePts = age >= 365 ? 25 : age >= 180 ? 18 : age >= 90 ? 10 : age >= 30 ? 5 : 0
  score += agePts
  factors.push(agePts >= 18 ? 'You have had your wallet for a long time' : agePts > 0 ? 'Your wallet is fairly new' : 'Your wallet is new: limits start small')
  const inPts = inflow >= 500_000 ? 25 : inflow >= 200_000 ? 18 : inflow >= 50_000 ? 10 : inflow > 0 ? 5 : 0
  score += inPts
  factors.push(inPts >= 18 ? 'Regular money coming into your wallet' : inPts > 0 ? 'Some money coming into your wallet' : 'Little money has come into your wallet lately')
  const payPts = a.payments >= 30 ? 15 : a.payments >= 10 ? 10 : a.payments >= 3 ? 5 : 0
  score += payPts
  if (payPts) factors.push('You use EcoCash to pay often')
  if (user.kyc_tier >= 2) {
    score += 15
    factors.push('Your ID is fully verified (KYC tier 2)')
  }
  const onTime = Math.min(3, Number(h.on_time))
  if (onTime) {
    score += onTime * 5
    factors.push(`You repaid ${h.on_time === 1 ? 'a loan' : `${h.on_time} loans`} on time`)
  }
  if (Number(h.late)) {
    score -= 20
    factors.push('A past loan was repaid late')
  }
  score = Math.max(0, Math.min(100, score))
  // The limit grows with the score, never above the portal's largest limit, nor far above what comes in.
  const byScore = Math.floor((maxLimitCents * score) / 100)
  const byInflow = Math.max(10_000, Math.floor(inflow / 2))
  const limitCents = Math.floor(Math.min(maxLimitCents, byScore, byInflow) / 1000) * 1000
  return { score, limitCents, factors, walletAgeDays: age, inflow90dCents: inflow, payments90d: a.payments, kycTier: user.kyc_tier }
}

// ---------- loans ----------

interface LoanRow {
  id: string; reference: string; user_id: string; partner_name: string; partner_ref: string | null; product_code: string; product_name: LocalizedText
  amount_cents: number; fee_cents: number; repaid_cents: number; status: 'declined' | 'active' | 'repaid'; due_date: string; decline_reason: string | null
  created_at: Date; overdue: boolean
}
const LOAN_SELECT = `SELECT l.*, l.due_date::text AS due_date, (l.status = 'active' AND l.due_date < ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date) AS overdue FROM micro_loans l`

async function toLoans(q: Queryable, rows: LoanRow[]): Promise<MicroLoan[]> {
  if (!rows.length) return []
  const reps = await q.query<{ loan_id: string; amount_cents: number; auto: boolean; created_at: Date }>(
    'SELECT loan_id, amount_cents, auto, created_at FROM micro_loan_repayments WHERE loan_id = ANY($1) ORDER BY created_at',
    [rows.map((r) => r.id)],
  )
  return rows.map((r) => {
    const total = Number(r.amount_cents) + Number(r.fee_cents)
    const l: MicroLoan = {
      id: r.id,
      reference: r.reference,
      productCode: r.product_code,
      productName: r.product_name,
      partnerName: r.partner_name,
      amount: fromCents(Number(r.amount_cents)),
      fee: fromCents(Number(r.fee_cents)),
      total: fromCents(total),
      repaid: fromCents(Number(r.repaid_cents)),
      outstanding: r.status === 'declined' ? 0 : fromCents(total - Number(r.repaid_cents)),
      status: r.status === 'active' && r.overdue ? 'overdue' : r.status,
      dueDate: r.due_date,
      createdAt: iso(r.created_at),
      repayments: reps.filter((x) => x.loan_id === r.id).map((x) => ({ amount: fromCents(Number(x.amount_cents)), at: iso(x.created_at), auto: x.auto })),
    }
    if (r.decline_reason) l.declineReason = r.decline_reason
    return l
  })
}

async function loanById(q: Queryable, id: string): Promise<MicroLoan> {
  const [l] = await toLoans(q, await q.query<LoanRow>(`${LOAN_SELECT} WHERE l.id = $1`, [id]))
  if (!l) throw notFound('Loan not found')
  return l
}

export async function myLoans(q: Queryable, me: UserRow): Promise<MicroLoan[]> {
  return toLoans(q, await q.query<LoanRow>(`${LOAN_SELECT} WHERE l.user_id = $1 ORDER BY l.created_at DESC LIMIT 50`, [me.id]))
}

/** What this person can borrow now, and why. Logged in AI governance. */
export async function loanOffer(q: Queryable, me: UserRow, log = true): Promise<LoanOffer & { score: WalletScore | null }> {
  const s = await getLoanSettings(q)
  const largest = Math.max(0, ...s.products.map((p) => p.max)) * 100
  const none = (reason: string): LoanOffer & { score: null } => ({ limit: 0, reason, factors: [], score: null })
  if (!s.enabled || !s.products.length) return none('Loans aren’t available right now')
  if (me.kyc_tier < s.minKycTier) return none('Verify your ID (KYC tier 2) to borrow')
  const [open] = await q.query<{ reference: string }>(`SELECT reference FROM micro_loans WHERE user_id = $1 AND status = 'active'`, [me.id])
  if (open) return none(`Repay loan ${open.reference} first: you can have one loan at a time`)
  const model = await getModel(q, 'loan_score')
  if (model.mode === 'off') return { limit: fromCents(largest), factors: [], score: null } // the partner decides alone
  const score = await scoreWallet(q, me, Math.min(largest, model.params.maxLimit * 100))
  const eligible = score.score >= model.params.minScore
  if (log) {
    await logDecision(q, {
      model: 'loan_score', version: model.version, shadow: model.mode === 'shadow', userId: me.id, score: score.score,
      outcome: eligible ? 'allow' : 'flag', summary: `Suggested limit ${formatM(eligible ? score.limitCents : 0)}`,
      reasons: score.factors.map((f) => ({ feature: f, points: 0, detail: f })) as never,
    })
  }
  if (model.mode === 'shadow') return { limit: fromCents(largest), factors: [], score }
  if (!eligible || score.limitCents <= 0) return { limit: 0, reason: 'You can’t borrow yet. Keep using EcoCash and check again soon', factors: score.factors, score }
  return { limit: fromCents(score.limitCents), factors: score.factors, score }
}

function product(s: LoanSettings, code: string): LoanProduct {
  const p = s.products.find((x) => x.code === code)
  if (!p) throw notFound('No such loan product')
  return p
}

export function quoteLoan(p: LoanProduct, amountCents: number): LoanQuote {
  if (amountCents < p.min * 100 || amountCents > p.max * 100) throw validation(`${p.name.en} is from ${formatM(p.min * 100)} to ${formatM(p.max * 100)}`)
  const fee = Math.round((amountCents * p.feePercent) / 100)
  return { amount: fromCents(amountCents), fee: fromCents(fee), total: fromCents(amountCents + fee), dueDate: addDays(MASERU_DAY(), p.termDays), termDays: p.termDays }
}

export async function quote(q: Queryable, code: string, amount: number): Promise<LoanQuote> {
  return quoteLoan(product(await getLoanSettings(q), code), paymentCents(amount))
}

export async function applyForLoan(ctx: Ctx, lender: LenderGateway, me: UserRow, body: { productCode: string; amount: number; consent: boolean; pin: string; clientId: string }): Promise<MicroLoan> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM micro_loans WHERE user_id = $1 AND client_id = $2', [me.id, body.clientId])
  if (dup) return loanById(ctx.db, dup.id)
  if (body.consent !== true) throw validation('Agree to share your EcoCash activity with the lending partner to apply')
  const s = await getLoanSettings(ctx.db)
  const p = product(s, body.productCode)
  const amountCents = paymentCents(body.amount)
  const q = quoteLoan(p, amountCents)
  const offer = await loanOffer(ctx.db, me, false)
  if (offer.limit <= 0) throw new AppError('VALIDATION', offer.reason ?? 'You can’t borrow right now')
  if (amountCents > Math.round(offer.limit * 100)) throw new AppError('LIMIT_EXCEEDED', `You can borrow up to ${formatM(Math.round(offer.limit * 100))} right now`)
  await checkPin(ctx.db, me, body.pin)

  const id = newId()
  const feeCents = Math.round(q.fee * 100)
  const [{ reference }] = await ctx.db.query<{ reference: string }>(`SELECT 'LN-' || lpad(nextval('micro_loan_seq')::text, 6, '0') AS reference`)
  const score = offer.score ?? (await scoreWallet(ctx.db, me, Math.round(offer.limit * 100)))
  const decision = await lender.apply({
    reference, msisdn: me.msisdn ?? '', fullName: me.name, idNumber: (me as UserRow & { id_number?: string | null }).id_number ?? null,
    productCode: p.code, amountCents, feeCents, termDays: p.termDays,
    walletSummary: { score: score.score, suggestedLimitCents: Math.round(offer.limit * 100), factors: score.factors, walletAgeDays: score.walletAgeDays, inflow90dCents: score.inflow90dCents, payments90d: score.payments90d, kycTier: score.kycTier },
  }).catch((err) => {
    ctx.log.warn({ err: (err as Error).message }, 'lender apply failed')
    throw new AppError('UNKNOWN', 'The lending partner isn’t answering right now. Nothing was borrowed. Try again later')
  })

  const insert = (q2: Queryable, status: 'declined' | 'active', extra: { partnerRef?: string; reason?: string }) =>
    q2.query(
      `INSERT INTO micro_loans (id, reference, user_id, client_id, partner_name, partner_ref, product_code, product_name, amount_cents, fee_cents, status, due_date, decline_reason, consent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
      [id, reference, me.id, body.clientId, s.partnerName, extra.partnerRef ?? null, p.code, JSON.stringify(p.name), amountCents, feeCents, status, q.dueDate, extra.reason ?? null],
    )
  if (!decision.approved) {
    await insert(ctx.db, 'declined', { reason: decision.reason })
    return loanById(ctx.db, id)
  }
  await ctx.tx(async (q2, out) => {
    await insert(q2, 'active', { partnerRef: decision.partnerRef })
    // The partner's money enters the wallet system: from outside, to the borrower.
    const result = await ctx.ledger.transfer(q2, { kind: 'loan', fromUserId: null, toUserId: me.id, amountCents, label: `${s.partnerName} · loan ${reference}` })
    for (const [userId, cents] of result.balances) out.balance(userId, cents)
    await q2.query('UPDATE micro_loans SET disbursed_tx = $2 WHERE id = $1', [id, result.tx.id])
    out.notify({
      userIds: [me.id], category: 'money', title: 'Loan paid into your wallet',
      body: `${formatM(amountCents)} from ${s.partnerName} is in your wallet (loan ${reference}). Repay ${formatM(amountCents + feeCents)} by ${q.dueDate}.`,
      data: { screen: 'loans' },
    })
  })
  return loanById(ctx.db, id)
}

/** Repays part or all of a loan from the wallet. auto: the due-date collection (no PIN; agreed when applying). */
async function repayCents(ctx: Ctx, lender: LenderGateway, loanId: string, userId: string, amountCents: number, auto: boolean): Promise<void> {
  const ref = await ctx.tx(async (q, out) => {
    const [l] = await q.query<LoanRow>(`${LOAN_SELECT} WHERE l.id = $1 FOR UPDATE OF l`, [loanId])
    if (!l || l.user_id !== userId) throw notFound('Loan not found')
    if (l.status !== 'active') throw conflict(`Loan ${l.reference} is ${l.status}`)
    const owed = Number(l.amount_cents) + Number(l.fee_cents) - Number(l.repaid_cents)
    if (amountCents > owed) throw validation(`You owe ${formatM(owed)} on this loan`)
    const result = await ctx.ledger.transfer(q, { kind: 'loan_repay', fromUserId: userId, toUserId: null, amountCents, label: `${l.partner_name} · repay ${l.reference}` })
    for (const [uid, cents] of result.balances) out.balance(uid, cents)
    await q.query('INSERT INTO micro_loan_repayments (id, loan_id, amount_cents, auto, transaction_id) VALUES ($1, $2, $3, $4, $5)', [newId(), loanId, amountCents, auto, result.tx.id])
    const done = amountCents === owed
    // EcoCash Rewards: a bonus for a loan repaid in full by its due date.
    if (done && l.due_date >= MASERU_DAY()) await awardMilestone(q, userId, 'loan_on_time', `loan_on_time:${loanId}`)
    await q.query(`UPDATE micro_loans SET repaid_cents = repaid_cents + $2, status = CASE WHEN $3 THEN 'repaid' ELSE status END, repaid_at = CASE WHEN $3 THEN now() ELSE repaid_at END WHERE id = $1`, [loanId, amountCents, done])
    out.notify({
      userIds: [userId], category: 'money', title: done ? 'Loan repaid' : 'Loan repayment',
      body: done ? `Loan ${l.reference} is fully repaid. Thank you.` : `${formatM(amountCents)}${auto ? ' was collected' : ' paid'} on loan ${l.reference}. ${formatM(owed - amountCents)} still to repay by ${l.due_date}.`,
      data: { screen: 'loans' },
    })
    return { partnerRef: l.partner_ref, reference: result.tx.reference }
  })
  if (ref.partnerRef) await lender.repaid(ref.partnerRef, amountCents, ref.reference).catch((err) => ctx.log.warn({ err: (err as Error).message }, 'lender repaid notice failed'))
}

export async function repayLoan(ctx: Ctx, lender: LenderGateway, me: UserRow, id: string, body: { amount: number; pin: string }): Promise<MicroLoan> {
  const amountCents = paymentCents(body.amount)
  const [l] = await ctx.db.query<{ user_id: string }>('SELECT user_id FROM micro_loans WHERE id = $1', [id])
  if (!l || l.user_id !== me.id) throw notFound('Loan not found')
  await checkPin(ctx.db, me, body.pin)
  await repayCents(ctx, lender, id, me.id, amountCents, false)
  return loanById(ctx.db, id)
}

// ---------- reminders and due-date collection ----------

export async function sweepLoans(ctx: Ctx, lender: LenderGateway, today = MASERU_DAY()): Promise<{ reminded: number; collected: number }> {
  const s = await getLoanSettings(ctx.db)
  const open = await ctx.db.query<{ id: string; user_id: string; reference: string; due_date: string; owed: number; balance: number }>(
    `SELECT l.id, l.user_id, l.reference, l.due_date::text AS due_date, (l.amount_cents + l.fee_cents - l.repaid_cents) AS owed, u.balance_cents AS balance
     FROM micro_loans l JOIN users u ON u.id = l.user_id WHERE l.status = 'active'`,
  )
  let reminded = 0
  let collected = 0
  for (const l of open) {
    const owed = Number(l.owed)
    // Due-date collection: whatever the wallet holds, up to what is owed.
    if (s.autoCollect && today >= l.due_date && Number(l.balance) > 0) {
      const take = Math.min(owed, Number(l.balance))
      try {
        await repayCents(ctx, lender, l.id, l.user_id, take, true)
        collected++
        if (take === owed) continue
      } catch (err) {
        ctx.log.warn({ err: (err as Error).message, loan: l.reference }, 'loan collection failed')
      }
    }
    const kind = today < l.due_date ? (today >= addDays(l.due_date, -s.remindDaysBefore) ? 'due_soon' : null) : today === l.due_date ? 'due_today' : 'overdue'
    if (!kind) continue
    // Overdue: at most once a week.
    const day = kind === 'overdue' ? addDays(l.due_date, Math.floor((Date.parse(today) - Date.parse(l.due_date)) / (7 * 86_400_000)) * 7 + 1) : kind === 'due_soon' ? l.due_date : today
    const fresh = await ctx.db.query('INSERT INTO micro_loan_reminders (loan_id, kind, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING loan_id', [l.id, kind, day])
    if (!fresh.length) continue
    const [now] = await ctx.db.query<{ owed: number }>('SELECT (amount_cents + fee_cents - repaid_cents) AS owed FROM micro_loans WHERE id = $1', [l.id])
    const left = formatM(Number(now.owed))
    const body = kind === 'due_soon' ? `Loan ${l.reference}: ${left} is due on ${l.due_date}.${s.autoCollect ? ' It will be taken from your wallet on the day.' : ''}`
      : kind === 'due_today' ? `Loan ${l.reference}: ${left} is due today. Repay in Loans.`
        : `Loan ${l.reference} is overdue: ${left} still to repay. Repay in Loans to keep borrowing.`
    await ctx.tx(async (_q, out) => out.notify({ userIds: [l.user_id], category: 'money', title: 'Loan reminder', body, data: { screen: 'loans' } }))
    reminded++
  }
  return { reminded, collected }
}

export function createMicroLoanSweeper(ctx: Ctx, lender: LenderGateway, everyMs = 60 * 60_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweepLoans(ctx, lender).catch((err) => ctx.log.warn({ err: (err as Error).message }, 'micro loan sweep failed'))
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

export async function adminLoans(q: Queryable, status: string | null, page: number, pageSize: number): Promise<Page<AdminMicroLoan> & { counts: Record<string, number> }> {
  const where = `($1::text IS NULL OR (CASE WHEN l.status = 'active' AND l.due_date < ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date THEN 'overdue' ELSE l.status END) = $1)`
  const [{ total }] = await q.query<{ total: number }>(`SELECT count(*)::int AS total FROM micro_loans l WHERE ${where}`, [status])
  const rows = await q.query<LoanRow>(`${LOAN_SELECT} WHERE ${where} ORDER BY l.created_at DESC LIMIT $2 OFFSET $3`, [status, pageSize, (page - 1) * pageSize])
  const loans = await toLoans(q, rows)
  const users = await getUsers(q, rows.map((r) => r.user_id))
  const groups = await q.query<{ s: string; n: number }>(
    `SELECT CASE WHEN status = 'active' AND due_date < ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date THEN 'overdue' ELSE status END AS s, count(*)::int AS n FROM micro_loans GROUP BY 1`,
  )
  const counts: Record<string, number> = { 'status:all': groups.reduce((a, g) => a + g.n, 0) }
  for (const g of groups) counts[`status:${g.s}`] = g.n
  return {
    items: loans.map((l, i) => ({ ...l, borrower: toPublicUser(users.get(rows[i].user_id)!), partnerRef: rows[i].partner_ref })),
    total, page, pageSize, counts,
  }
}
