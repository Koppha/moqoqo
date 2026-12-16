// Saved bills, saved recipients and stop orders. Contract: shared/api.ts "Saved bills, saved recipients and stop orders".
import {
  MAX_SAVED_PER_BILLER,
  MAX_SAVED_RECIPIENTS,
  MAX_STOP_ORDERS,
  nextStopOrderDate,
  LOW_FUNDS_WARN_CHOICES,
  STOP_ORDER_KINDS,
  type LocalizedText,
  type StopOrderBiller,
  type StopOrderOptions,
  type StopOrderUpdateBody,
  type SavedBill,
  type SavedBillBody,
  type SavedRecipient,
  type ServiceDef,
  type StopOrder,
  type StopOrderBody,
  type StopOrderKind,
  type StopOrderRun,
  type StopOrderSettings,
  type StopOrderSummary,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, notFound, validation } from '../errors'
import { newId } from '../lib/crypto'
import { normalizeMsisdn } from '../lib/msisdn'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import * as catalogue from './catalogue'
import { ensurePairChat } from './chats'
import { getSetting, setSetting } from './maintenance'
import { payBill, payMerchantInTx, requireMerchant, sendMoney } from './money'
import { checkPin } from './pins'
import { displayName, getUser, getUsers, requireWallet, toPublicUser, type UserRow } from './users'

const LEC = { name: { en: 'LEC', st: 'LEC' }, icon: 'flash', color: '#F59E0B' }

/** The field a saved account fills (the first required account, number or phone field) and the amount field. */
function billFields(def: ServiceDef): { account: string; amount: string } | null {
  const account = def.fields.find((f) => f.required && (f.type === 'text' || f.type === 'number' || f.type === 'phone'))
  const amount = def.fields.find((f) => f.type === 'amount')
  // Other required fields (a list, a date) can't be filled in by a saved bill.
  const others = def.fields.filter((f) => f.required && f !== account && f !== amount)
  return account && amount && others.length === 0 ? { account: account.key, amount: amount.key } : null
}

async function targetInfo(q: Queryable, target: string): Promise<{ name: LocalizedText; icon: string; color: string; image?: string; def?: ServiceDef }> {
  if (target === 'lec') return LEC
  const id = /^service:(.+)$/.exec(target)?.[1]
  if (!id) throw validation('target is "lec" or "service:<id>"')
  const def = await catalogue.requireService(q, id, { enabledOnly: true })
  if (!billFields(def)) throw validation(`${def.name.en} can't be saved: it needs more than an account and an amount`)
  return { name: def.name, icon: def.icon, color: def.color, image: def.image, def }
}

// ---------- saved bills ----------

interface SavedBillRow { id: string; target: string; account: string; nickname: string; created_at: Date }

export async function listSavedBills(q: Queryable, userId: string): Promise<SavedBill[]> {
  const rows = await q.query<SavedBillRow>('SELECT * FROM saved_bills WHERE user_id = $1 ORDER BY target, created_at', [userId])
  const out: SavedBill[] = []
  for (const r of rows) {
    // A biller since removed or turned off in the portal drops out of the list (its saved account stays, unused).
    const info = await targetInfo(q, r.target).catch(() => null)
    if (!info) continue
    out.push({ id: r.id, target: r.target, account: r.account, nickname: r.nickname, billerName: info.name, icon: info.icon, color: info.color, ...(info.image ? { image: info.image } : {}), createdAt: iso(r.created_at) })
  }
  return out
}

export async function saveBill(q: Queryable, userId: string, body: SavedBillBody): Promise<SavedBill> {
  const account = body.account.replace(/\s+/g, ' ').trim()
  const nickname = body.nickname.trim()
  if (account.length < 3 || account.length > 40) throw validation('The account number is 3 to 40 characters')
  if (!nickname || nickname.length > 30) throw validation('Give it a name of up to 30 characters, like "Home"')
  await targetInfo(q, body.target)
  const [{ n }] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM saved_bills WHERE user_id = $1 AND target = $2', [userId, body.target])
  const [same] = await q.query<{ id: string }>('SELECT id FROM saved_bills WHERE user_id = $1 AND target = $2 AND account = $3', [userId, body.target, account])
  if (same) {
    await q.query('UPDATE saved_bills SET nickname = $2 WHERE id = $1', [same.id, nickname])
  } else {
    if (n >= MAX_SAVED_PER_BILLER) throw new AppError('LIMIT_EXCEEDED', `You can save up to ${MAX_SAVED_PER_BILLER} accounts for each biller. Remove one first`)
    await q.query('INSERT INTO saved_bills (id, user_id, target, account, nickname) VALUES ($1, $2, $3, $4, $5)', [newId(), userId, body.target, account, nickname])
  }
  const all = await listSavedBills(q, userId)
  return all.find((b) => b.target === body.target && b.account === account)!
}

export async function deleteSavedBill(q: Queryable, userId: string, id: string) {
  const [used] = await q.query<{ label: string }>(`SELECT label FROM stop_orders WHERE saved_bill_id = $1 AND status <> 'ended'`, [id])
  if (used) throw conflict(`The stop order "${used.label}" pays this. Cancel it first`)
  const [r] = await q.query('DELETE FROM saved_bills WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId])
  if (!r) throw notFound('Saved bill not found')
}

// ---------- saved recipients ----------

interface RecipientRow { id: string; contact_id: string; nickname: string; created_at: Date }

async function toRecipient(q: Queryable, r: RecipientRow): Promise<SavedRecipient> {
  const u = await getUser(q, r.contact_id)
  return { id: r.id, user: toPublicUser(u!), nickname: r.nickname, createdAt: iso(r.created_at) }
}

export async function listRecipients(q: Queryable, userId: string): Promise<SavedRecipient[]> {
  const rows = await q.query<RecipientRow>('SELECT * FROM saved_recipients WHERE user_id = $1 ORDER BY created_at', [userId])
  return Promise.all(rows.map((r) => toRecipient(q, r)))
}

export async function saveRecipient(q: Queryable, me: UserRow, msisdn: string, nickname = ''): Promise<SavedRecipient> {
  const who = await requireWallet(q, normalizeMsisdn(msisdn))
  if (who.id === me.id) throw validation('That is your own number')
  const nick = nickname.trim().slice(0, 30)
  const [same] = await q.query<RecipientRow>('SELECT * FROM saved_recipients WHERE user_id = $1 AND contact_id = $2', [me.id, who.id])
  if (same) {
    const [r] = await q.query<RecipientRow>('UPDATE saved_recipients SET nickname = $2 WHERE id = $1 RETURNING *', [same.id, nick])
    return toRecipient(q, r)
  }
  const [{ n }] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM saved_recipients WHERE user_id = $1', [me.id])
  if (n >= MAX_SAVED_RECIPIENTS) throw new AppError('LIMIT_EXCEEDED', `You can save up to ${MAX_SAVED_RECIPIENTS} people. Remove one first`)
  const [r] = await q.query<RecipientRow>('INSERT INTO saved_recipients (id, user_id, contact_id, nickname) VALUES ($1, $2, $3, $4) RETURNING *', [newId(), me.id, who.id, nick])
  return toRecipient(q, r)
}

export async function deleteRecipient(q: Queryable, userId: string, id: string) {
  const [used] = await q.query<{ label: string }>(`SELECT label FROM stop_orders WHERE recipient_id = $1 AND status <> 'ended'`, [id])
  if (used) throw conflict(`The stop order "${used.label}" pays this person. Cancel it first`)
  const [r] = await q.query('DELETE FROM saved_recipients WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId])
  if (!r) throw notFound('Saved person not found')
}

// ---------- what can be set up (portal) ----------

export const DEFAULT_STOP_ORDER_SETTINGS: StopOrderSettings = {
  enabled: true,
  kinds: { bill: true, send: true, airtime: true, bundle: true, merchant: true },
  frequencies: { daily: true, weekly: true, monthly: true },
  maxActive: MAX_STOP_ORDERS,
  maxAmount: 5000,
  lowFundsWarnDays: [7, 1],
}

/** Warning days from the allowed choices, once each, furthest first. */
export function cleanWarnDays(days: readonly number[]): number[] {
  return [...new Set(days)].filter((d) => (LOW_FUNDS_WARN_CHOICES as readonly number[]).includes(d)).sort((a, b) => b - a)
}

export async function getStopOrderSettings(q: Queryable): Promise<StopOrderSettings> {
  const s = await getSetting<Partial<StopOrderSettings> & { lowFundsDays?: number }>(q, 'stop_orders')
  const d = DEFAULT_STOP_ORDER_SETTINGS
  const { lowFundsDays: _old, ...rest } = s ?? {}
  return {
    ...d, ...rest, kinds: { ...d.kinds, ...(s?.kinds ?? {}) }, frequencies: { ...d.frequencies, ...(s?.frequencies ?? {}) },
    lowFundsWarnDays: cleanWarnDays(s?.lowFundsWarnDays ?? d.lowFundsWarnDays),
  }
}

export async function setStopOrderSettings(q: Queryable, s: StopOrderSettings): Promise<StopOrderSettings> {
  if (!Object.values(s.frequencies).some(Boolean)) throw validation('Offer at least one frequency')
  await setSetting(q, 'stop_orders', { ...s, lowFundsWarnDays: cleanWarnDays(s.lowFundsWarnDays) })
  return getStopOrderSettings(q)
}

/** What the app may set up: the portal's settings and the billers a stop order can pay. */
export async function stopOrderOptions(q: Queryable): Promise<StopOrderOptions> {
  const billers: StopOrderBiller[] = [{ target: 'lec', ...LEC }]
  for (const def of await catalogue.listServices(q, { enabledOnly: true })) {
    if (def.executor === 'bill' && billFields(def)) billers.push({ target: `service:${def.id}`, name: def.name, icon: def.icon, color: def.color, ...(def.image ? { image: def.image } : {}) })
  }
  return { ...(await getStopOrderSettings(q)), billers }
}

export async function stopOrderSummary(q: Queryable): Promise<StopOrderSummary> {
  const rows = await q.query<{ kind: StopOrderKind; status: string; n: number }>(`SELECT kind, status, count(*)::int AS n FROM stop_orders WHERE status <> 'ended' GROUP BY kind, status`)
  const byKind = Object.fromEntries(STOP_ORDER_KINDS.map((k) => [k, 0])) as Record<StopOrderKind, number>
  let active = 0
  let paused = 0
  for (const r of rows) {
    byKind[r.kind] += r.n
    if (r.status === 'active') active += r.n
    else paused += r.n
  }
  const [runs] = await q.query<{ paid: number; failed: number; cents: string }>(
    `SELECT count(*) FILTER (WHERE status = 'paid')::int AS paid, count(*) FILTER (WHERE status = 'failed')::int AS failed,
       COALESCE(sum(amount_cents) FILTER (WHERE status = 'paid'), 0)::text AS cents
     FROM stop_order_runs WHERE created_at > now() - interval '30 days'`,
  )
  return { active, paused, byKind, paid30d: runs.paid, failed30d: runs.failed, amount30d: fromCents(Number(runs.cents)) }
}

// ---------- stop orders ----------

interface OrderRow {
  id: string; user_id: string; kind: StopOrderKind; saved_bill_id: string | null; recipient_id: string | null; label: string
  phone: string | null; price_plan_code: string | null; merchant_id: string | null
  amount_cents: string; frequency: StopOrder['frequency']; day: number; next_run: string; retry_of: string | null; end_date: string | null
  remaining: number | null; status: StopOrder['status']; note: string | null; created_at: Date
  name: string | null; warn_days: number[] | null
}
const ORDER_COLS = `id, user_id, kind, saved_bill_id, recipient_id, label, phone, price_plan_code, merchant_id, amount_cents, frequency, day, next_run::text AS next_run,
  retry_of::text AS retry_of, end_date::text AS end_date, remaining, status, note, created_at, name, warn_days`
/** What messages call it: its name, else what it pays. */
const titleOf = (r: { name: string | null; label: string }) => r.name || r.label

/** Today's date in Maseru (UTC+2), YYYY-MM-DD. */
export const maseruToday = (now = new Date()) => new Date(now.getTime() + 2 * 3600_000).toISOString().slice(0, 10)
const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`)
  x.setUTCDate(x.getUTCDate() + n)
  return x.toISOString().slice(0, 10)
}

async function toOrder(q: Queryable, r: OrderRow, defaultWarnDays?: number[]): Promise<StopOrder> {
  const warnDays = r.warn_days ?? defaultWarnDays ?? (await getStopOrderSettings(q)).lowFundsWarnDays
  const [last] = await q.query<{ status: StopOrderRun['status']; error: string | null; created_at: Date }>(
    'SELECT status, error, created_at FROM stop_order_runs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [r.id])
  const merchant = r.merchant_id ? (await getUsers(q, [r.merchant_id])).get(r.merchant_id) : undefined
  return {
    id: r.id, kind: r.kind, label: r.label, amount: fromCents(Number(r.amount_cents)), frequency: r.frequency, day: r.day, nextRun: r.next_run,
    status: r.status, createdAt: iso(r.created_at), warnDays,
    ...(r.name ? { name: r.name } : {}),
    ...(r.saved_bill_id ? { savedBillId: r.saved_bill_id } : {}),
    ...(r.recipient_id ? { recipientId: r.recipient_id } : {}),
    ...(r.phone ? { phone: r.phone } : {}),
    ...(r.price_plan_code ? { pricePlanCode: r.price_plan_code } : {}),
    ...(merchant ? { merchant: { code: merchant.code ?? '', name: displayName(merchant) } } : {}),
    ...(r.end_date ? { endDate: r.end_date } : {}),
    ...(r.remaining !== null ? { remaining: r.remaining } : {}),
    ...(r.note ? { note: r.note } : {}),
    ...(last ? { last: { at: iso(last.created_at), status: last.status, ...(last.error ? { error: last.error } : {}) } } : {}),
  }
}

export async function listStopOrders(q: Queryable, userId: string): Promise<StopOrder[]> {
  const rows = await q.query<OrderRow>(`SELECT ${ORDER_COLS} FROM stop_orders WHERE user_id = $1 ORDER BY status = 'ended', next_run, created_at`, [userId])
  const { lowFundsWarnDays } = await getStopOrderSettings(q)
  return Promise.all(rows.map((r) => toOrder(q, r, lowFundsWarnDays)))
}

async function requireOrder(q: Queryable, userId: string, id: string): Promise<OrderRow> {
  const [r] = await q.query<OrderRow>(`SELECT ${ORDER_COLS} FROM stop_orders WHERE id = $1 AND user_id = $2`, [id, userId])
  if (!r) throw notFound('Stop order not found')
  return r
}

/** The Econet number for airtime or a bundle: 8 digits (the service form checks the network). */
const phone8 = (raw: string | undefined) => {
  const d = (raw ?? '').replace(/\D/g, '').replace(/^266(?=\d{8}$)/, '')
  if (!/^\d{8}$/.test(d)) throw validation('Enter the 8-digit number to top up')
  return d
}

/** The enabled portal service for an executor (airtime, bundle). */
async function serviceFor(q: Queryable, executor: 'airtime' | 'bundle'): Promise<ServiceDef> {
  const def = (await catalogue.listServices(q, { enabledOnly: true })).find((d) => d.executor === executor)
  if (!def) throw new AppError('FORBIDDEN', executor === 'airtime' ? 'Airtime isn’t available right now' : 'Bundles aren’t available right now')
  return def
}

/** A bundle in the catalogue by its pricePlanCode: its name and price. */
async function bundleByCode(q: Queryable, code: string): Promise<{ name: string; priceCents: number }> {
  const [b] = await q.query<{ name: { en: string }; price_cents: string }>(
    `SELECT name, price_cents FROM bundle_nodes WHERE kind = 'bundle' AND enabled AND price_plan_code = $1`, [code])
  if (!b) throw validation('That bundle isn’t offered any more. Pick another')
  return { name: b.name.en, priceCents: Number(b.price_cents) }
}

export async function createStopOrder(ctx: Ctx, me: UserRow, body: StopOrderBody, now = new Date()): Promise<StopOrder> {
  const settings = await getStopOrderSettings(ctx.db)
  if (!settings.enabled || !settings.kinds[body.kind]) throw new AppError('FORBIDDEN', 'This kind of stop order isn’t available right now')
  if (!settings.frequencies[body.frequency]) throw validation(`${body.frequency[0].toUpperCase()}${body.frequency.slice(1)} stop orders aren’t available`)
  const day = body.frequency === 'daily' ? 0 : body.day
  if (body.frequency === 'monthly' ? !(Number.isInteger(day) && day >= 0 && day <= 28) : !(Number.isInteger(day) && day >= 0 && day <= 6)) {
    throw validation(body.frequency === 'monthly' ? 'Pick a day of the month from 1 to 28, or the last day' : 'Pick a day of the week')
  }
  const today = maseruToday(now)
  if (body.endDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.endDate)) throw validation('endDate is YYYY-MM-DD')
  if (body.endDate && body.endDate < today) throw validation('The end date has passed')
  if (body.payments !== undefined && !(Number.isInteger(body.payments) && body.payments >= 1 && body.payments <= 366)) throw validation('Number of payments: 1 to 366')
  const note = body.note?.trim().slice(0, 60) || null
  const name = body.name?.replace(/\s+/g, ' ').trim() || null
  if (name && name.length > 40) throw validation('Give it a name of up to 40 characters, like "Rent"')
  const warnDays = body.warnDays === undefined ? null : cleanWarnDays(body.warnDays)
  /** A new bill account or person typed in here is saved once the PIN is right. */
  let saveAfterPin: ((q: Queryable) => Promise<{ savedBillId?: string; recipientId?: string }>) | null = null

  let label: string
  let amountCents: number
  const cols: { savedBillId: string | null; recipientId: string | null; phone: string | null; pricePlanCode: string | null; merchantId: string | null } =
    { savedBillId: null, recipientId: null, phone: null, pricePlanCode: null, merchantId: null }
  if (body.kind === 'bundle') {
    const code = (body.pricePlanCode ?? '').trim()
    const bundle = await bundleByCode(ctx.db, code)
    cols.phone = phone8(body.phone)
    cols.pricePlanCode = code
    const def = await serviceFor(ctx.db, 'bundle')
    await catalogue.quote(ctx, def.id, { number: cols.phone, bundle: code })
    amountCents = bundle.priceCents
    label = `${bundle.name} · ${cols.phone}`
  } else {
    amountCents = paymentCents(body.amount)
    if (body.kind === 'bill' && !body.savedBillId && body.billTarget) {
      // A biller and account typed in: saved as a bill (named after the stop order) once the PIN is right.
      const info = await targetInfo(ctx.db, body.billTarget)
      const account = (body.account ?? '').replace(/\s+/g, ' ').trim()
      if (account.length < 3 || account.length > 40) throw validation('Enter the account or meter number (3 to 40 characters)')
      const target = body.billTarget
      label = `${info.name.en} · ${account}`
      saveAfterPin = async (q) => ({ savedBillId: (await saveBill(q, me.id, { target, account, nickname: (name ?? account).slice(0, 30) })).id })
    } else if (body.kind === 'bill') {
      const [b] = await ctx.db.query<SavedBillRow>('SELECT * FROM saved_bills WHERE id = $1 AND user_id = $2', [body.savedBillId ?? '', me.id])
      if (!b) throw validation('Pick a biller and enter the account, or one of your saved bills')
      const info = await targetInfo(ctx.db, b.target)
      label = `${info.name.en} · ${b.nickname}`
      cols.savedBillId = b.id
    } else if (body.kind === 'send' && !body.recipientId && body.msisdn) {
      // A number typed in: the person is saved once the PIN is right.
      const who = await requireWallet(ctx.db, normalizeMsisdn(body.msisdn))
      if (who.id === me.id) throw validation('That is your own number')
      label = displayName(who)
      const msisdn = body.msisdn
      saveAfterPin = async (q) => ({ recipientId: (await saveRecipient(q, me, msisdn)).id })
    } else if (body.kind === 'send') {
      const [r] = await ctx.db.query<RecipientRow>('SELECT * FROM saved_recipients WHERE id = $1 AND user_id = $2', [body.recipientId ?? '', me.id])
      if (!r) throw validation('Enter a number, or pick one of your saved people')
      const u = await getUser(ctx.db, r.contact_id)
      label = r.nickname || displayName(u!)
      cols.recipientId = r.id
    } else if (body.kind === 'airtime') {
      cols.phone = phone8(body.phone)
      const def = await serviceFor(ctx.db, 'airtime')
      // Checks the number's network and the airtime limits now, not on the first payment day.
      await catalogue.quote(ctx, def.id, { number: cols.phone, amount: (amountCents / 100).toFixed(2) })
      label = `Airtime · ${cols.phone}`
    } else {
      const merchant = await requireMerchant(ctx.db, body.merchantCode)
      if (merchant.id === me.id) throw validation('You cannot pay yourself')
      cols.merchantId = merchant.id
      label = displayName(merchant)
    }
  }
  if (amountCents > settings.maxAmount * 100) throw new AppError('LIMIT_EXCEEDED', `A stop order can pay up to ${formatM(settings.maxAmount * 100)} each time`)
  const [{ n }] = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM stop_orders WHERE user_id = $1 AND status <> 'ended'`, [me.id])
  if (n >= settings.maxActive) throw new AppError('LIMIT_EXCEEDED', `You can have up to ${settings.maxActive} stop orders. Cancel one first`)
  await checkPin(ctx.db, me, body.pin)

  const first = nextStopOrderDate(body.frequency, day, today)
  if (body.endDate && first > body.endDate) throw validation('The first payment would be after the end date')
  const id = newId()
  await ctx.tx(async (q) => {
    if (saveAfterPin) Object.assign(cols, await saveAfterPin(q))
    await q.query(
      `INSERT INTO stop_orders (id, user_id, kind, saved_bill_id, recipient_id, phone, price_plan_code, merchant_id, label, amount_cents, frequency, day, next_run, end_date, remaining, note, name, warn_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)`,
      [id, me.id, body.kind, cols.savedBillId, cols.recipientId, cols.phone, cols.pricePlanCode, cols.merchantId, label, amountCents,
        body.frequency, day, first, body.endDate ?? null, body.payments ?? null, note, name, warnDays === null ? null : JSON.stringify(warnDays)],
    )
  })
  return toOrder(ctx.db, await requireOrder(ctx.db, me.id, id))
}

export async function setStopOrderStatus(q: Queryable, userId: string, id: string, status: 'active' | 'paused', now = new Date()): Promise<StopOrder> {
  const r = await requireOrder(q, userId, id)
  if (r.status === 'ended') throw conflict('This stop order has ended. Set up a new one')
  // Resuming after a pause: the next date from today, not the ones missed while paused.
  const next = status === 'active' && r.status === 'paused' ? nextStopOrderDate(r.frequency, r.day, maseruToday(now)) : r.next_run
  await q.query('UPDATE stop_orders SET status = $3, next_run = $4, retry_of = NULL WHERE id = $1 AND user_id = $2', [id, userId, status, next])
  return toOrder(q, await requireOrder(q, userId, id))
}

/** Pause or resume, rename, or change when to be warned about low funds. */
export async function updateStopOrder(q: Queryable, userId: string, id: string, body: StopOrderUpdateBody, now = new Date()): Promise<StopOrder> {
  const r = await requireOrder(q, userId, id)
  if (r.status === 'ended') throw conflict('This stop order has ended. Set up a new one')
  if (body.name !== undefined) {
    const name = body.name.replace(/\s+/g, ' ').trim() || null
    if (name && name.length > 40) throw validation('Give it a name of up to 40 characters, like "Rent"')
    await q.query('UPDATE stop_orders SET name = $2 WHERE id = $1', [id, name])
  }
  if (body.warnDays !== undefined) {
    await q.query('UPDATE stop_orders SET warn_days = $2::jsonb WHERE id = $1', [id, JSON.stringify(cleanWarnDays(body.warnDays))])
  }
  if (body.status) return setStopOrderStatus(q, userId, id, body.status, now)
  return toOrder(q, await requireOrder(q, userId, id))
}

export async function cancelStopOrder(q: Queryable, userId: string, id: string) {
  await requireOrder(q, userId, id)
  await q.query(`UPDATE stop_orders SET status = 'ended' WHERE id = $1`, [id])
}

export async function stopOrderRuns(q: Queryable, userId: string, id: string): Promise<StopOrderRun[]> {
  await requireOrder(q, userId, id)
  const rows = await q.query<{ id: string; due_on: string; status: StopOrderRun['status']; amount_cents: string; reference: string | null; error: string | null; created_at: Date }>(
    'SELECT id, due_on::text AS due_on, status, amount_cents, reference, error, created_at FROM stop_order_runs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 50', [id])
  return rows.map((r) => ({ id: r.id, dueOn: r.due_on, at: iso(r.created_at), status: r.status, amount: fromCents(Number(r.amount_cents)), ...(r.reference ? { reference: r.reference } : {}), ...(r.error ? { error: r.error } : {}) }))
}

/** Pays one order once, as the person, without their PIN (given when it was set up). Returns a reference. */
async function pay(ctx: Ctx, me: UserRow, r: OrderRow, dueOn: string): Promise<string> {
  const amount = fromCents(Number(r.amount_cents))
  const clientId = `so-${r.id}-${dueOn}`
  if (r.kind === 'airtime' || r.kind === 'bundle') {
    const def = await serviceFor(ctx.db, r.kind)
    const values: Record<string, string> = r.kind === 'airtime' ? { number: r.phone ?? '', amount: amount.toFixed(2) } : { number: r.phone ?? '', bundle: r.price_plan_code ?? '' }
    if (r.kind === 'bundle') await bundleByCode(ctx.db, r.price_plan_code ?? '')
    const res = await catalogue.submit(ctx, me, def.id, { values, pin: '', clientId }, { pinConfirmed: true })
    return res.reference
  }
  if (r.kind === 'merchant') {
    const [merchant] = await ctx.db.query<UserRow>(`SELECT * FROM users WHERE id = $1 AND role = 'merchant'`, [r.merchant_id ?? ''])
    if (!merchant) throw validation('This merchant no longer takes EcoCash payments')
    const res = await ctx.tx((q, out) => payMerchantInTx(ctx, q, out, me, merchant, Number(r.amount_cents), 'qr', r.note ?? `Stop order · ${titleOf(r)}`))
    return res.result.tx.reference
  }
  if (r.kind === 'send') {
    const [rec] = await ctx.db.query<RecipientRow>('SELECT * FROM saved_recipients WHERE id = $1', [r.recipient_id ?? ''])
    if (!rec) throw validation('The saved person was removed')
    const { chatId } = await ctx.tx((q, out) => ensurePairChat(q, out, me.id, rec.contact_id, { creatorId: me.id }))
    const res = await sendMoney(ctx, me, { chatId, toUserId: rec.contact_id, amount, pin: '', kind: 'money', note: r.note ?? `Stop order · ${titleOf(r)}`, clientId }, { pinConfirmed: true })
    return res.transaction.reference
  }
  const [b] = await ctx.db.query<SavedBillRow>('SELECT * FROM saved_bills WHERE id = $1', [r.saved_bill_id ?? ''])
  if (!b) throw validation('The saved bill was removed')
  if (b.target === 'lec') {
    const res = await payBill(ctx, me, { bill: 'lec', account: b.account, amount, pin: '' }, { pinConfirmed: true })
    return res.transaction.reference
  }
  const info = await targetInfo(ctx.db, b.target)
  const keys = billFields(info.def!)!
  const res = await catalogue.submit(ctx, me, info.def!.id, { values: { [keys.account]: b.account, [keys.amount]: amount.toFixed(2) }, pin: '', clientId }, { pinConfirmed: true })
  return res.reference
}

const shortOfMoney = (e: unknown) => {
  const err = e as { code?: string; message?: string }
  return err?.code === 'INSUFFICIENT_FUNDS' || (err?.code === '23514' && /balance/.test(err.message ?? ''))
}

/**
 * Pays every stop order due today (or earlier, e.g. after downtime). Short of money: tried again tomorrow once, then
 * missed. Either way the next date is worked out from the date it was due, and the person is told.
 */
export async function runDueStopOrders(ctx: Ctx, now = new Date()): Promise<{ paid: number; failed: number; retrying: number }> {
  const today = maseruToday(now)
  const due = await ctx.db.query<OrderRow>(`SELECT ${ORDER_COLS} FROM stop_orders WHERE status = 'active' AND next_run <= $1 ORDER BY next_run`, [today])
  const tally = { paid: 0, failed: 0, retrying: 0 }
  for (const r of due) {
    const me = await getUser(ctx.db, r.user_id)
    if (!me) continue
    const dueOn = r.retry_of ?? r.next_run
    const amount = formatM(Number(r.amount_cents))
    let status: StopOrderRun['status']
    let reference: string | null = null
    let error: string | null = null
    try {
      reference = await pay(ctx, me, r, dueOn)
      status = 'paid'
    } catch (e) {
      error = (e as Error).message || 'Payment failed'
      status = shortOfMoney(e) && !r.retry_of ? 'retrying' : 'failed'
      if (shortOfMoney(e)) error = 'Not enough money in the wallet'
    }
    await ctx.db.query('INSERT INTO stop_order_runs (id, order_id, due_on, status, amount_cents, reference, error) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [newId(), r.id, dueOn, status, r.amount_cents, reference, error])
    tally[status]++

    if (status === 'retrying') {
      await ctx.db.query('UPDATE stop_orders SET next_run = $2, retry_of = $3 WHERE id = $1', [r.id, addDays(today, 1), dueOn])
    } else {
      const remaining = r.remaining === null ? null : status === 'paid' ? r.remaining - 1 : r.remaining
      const next = nextStopOrderDate(r.frequency, r.day, addDays(dueOn, 1))
      const ended = remaining === 0 || (r.end_date !== null && next > r.end_date)
      await ctx.db.query('UPDATE stop_orders SET next_run = $2, retry_of = NULL, remaining = $3, status = $4 WHERE id = $1', [r.id, next, remaining, ended ? 'ended' : 'active'])
    }
    void ctx.notifier.send({
      userIds: [r.user_id],
      category: 'money',
      title: status === 'paid' ? 'Stop order paid' : status === 'retrying' ? 'Stop order: not enough money' : 'Stop order missed',
      body: status === 'paid' ? `${amount} paid: ${titleOf(r)}.`
        : status === 'retrying' ? `${amount} for ${titleOf(r)} could not be paid today. Top up: we try again tomorrow.`
        : `${amount} for ${titleOf(r)} was not paid${error ? ` (${error})` : ''}. It continues on its next date.`,
      data: { screen: 'transactions' },
    })
  }
  return tally
}

/**
 * Low funds: each stop order warns on the days before its date that the person chose (portal default: a week before
 * and the day before). On such a day, if the wallet won't cover everything due up to that date, the person is told what
 * is due and how much to top up. Each warning goes once. Fees aren't counted, so it says "about".
 */
export async function warnLowFunds(ctx: Ctx, now = new Date()): Promise<number> {
  const { lowFundsWarnDays: defaults } = await getStopOrderSettings(ctx.db)
  const today = maseruToday(now)
  const horizon = addDays(today, Math.max(...LOW_FUNDS_WARN_CHOICES))
  const rows = await ctx.db.query<{
    id: string; user_id: string; label: string; name: string | null; amount_cents: string; next_run: string; warn_days: number[] | null; low_funds_warned: string[]; balance: string
  }>(
    `SELECT o.id, o.user_id, o.label, o.name, o.amount_cents::text AS amount_cents, o.next_run::text AS next_run, o.warn_days, o.low_funds_warned,
       u.balance_cents::text AS balance
     FROM stop_orders o JOIN users u ON u.id = o.user_id
     WHERE o.status = 'active' AND o.next_run > $1 AND o.next_run <= $2
     ORDER BY o.user_id, o.next_run, o.amount_cents DESC`,
    [today, horizon],
  )
  const daysTo = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000)
  const byUser = new Map<string, typeof rows>()
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r])

  let warned = 0
  for (const [userId, orders] of byUser) {
    const balance = Math.max(0, Number(orders[0].balance))
    // Dates with a warning due today, from the orders that asked for one this many days before.
    const due = new Map<string, typeof rows>()
    for (const o of orders) {
      const days = daysTo(o.next_run)
      const key = `${o.next_run}:${days}`
      if ((o.warn_days ?? defaults).includes(days) && !o.low_funds_warned.includes(key)) due.set(o.next_run, [...(due.get(o.next_run) ?? []), o])
    }
    for (const [date, warnFor] of [...due].sort(([a], [b]) => a.localeCompare(b))) {
      const days = daysTo(date)
      // Marked either way, so a wallet that is fine now isn't warned again for this date and day.
      await ctx.db.query(
        `UPDATE stop_orders SET low_funds_warned = (SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM (
           SELECT k FROM jsonb_array_elements_text(low_funds_warned) AS k WHERE split_part(k, ':', 1) >= $3 UNION SELECT $2) x)
         WHERE id = ANY($1::text[])`,
        [warnFor.map((o) => o.id), `${date}:${days}`, today],
      )
      // Everything due up to that date has to come out of the same wallet.
      const total = orders.filter((o) => o.next_run <= date).reduce((s, o) => s + Number(o.amount_cents), 0)
      if (balance >= total) continue
      const when = days === 1 ? 'tomorrow' : days === 7 ? `in a week (${date})` : `in ${days} days (${date})`
      const names = warnFor.map(titleOf)
      const what = names.length === 1 ? names[0] : `${names.length} stop orders (${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''})`
      const dueThen = warnFor.reduce((s, o) => s + Number(o.amount_cents), 0)
      void ctx.notifier.send({
        userIds: [userId],
        category: 'money',
        title: days === 1 ? 'Top up for your stop order' : `Stop order ${when.split(' (')[0]}`,
        body: `${formatM(dueThen)} for ${what} is due ${when}, but you have ${formatM(balance)}. Top up about ${formatM(total - balance)} so it goes through.`,
        data: { url: '/stop-orders' },
      })
      warned++
    }
  }
  return warned
}
/** Checks for due stop orders every few minutes (they run once a day, on their date). */
export function createStopOrderSweeper(ctx: Ctx, everyMs = 5 * 60_000) {
  let timer: NodeJS.Timeout | null = null
  let busy = false
  const sweep = async () => {
    if (busy) return
    busy = true
    try {
      await runDueStopOrders(ctx)
      await warnLowFunds(ctx)
    } catch (err) {
      ctx.log.error({ err }, 'stop order sweep failed')
    } finally {
      busy = false
    }
  }
  return {
    sweep,
    start() {
      timer = setInterval(() => void sweep(), everyMs)
      timer.unref()
      void sweep()
    },
    stop() {
      if (timer) clearInterval(timer)
    },
  }
}
