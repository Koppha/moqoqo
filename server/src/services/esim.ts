// Travel eSIM (travel.etl.co.ls inside the app). Contract: shared/api.ts "Travel eSIM".
// Destinations and plans are managed in the portal; the eSIM itself comes from the supplier adapter (esimSupplier.ts,
// mock until the supplier is confirmed). Payment leaves the wallet like other ETL-sold services (kind 'service').
import type {
  AdminEsimDestination,
  AdminEsimOrder,
  AdminEsimOverview,
  AdminEsimPlan,
  EsimBuyBody,
  EsimCatalogue,
  EsimDestination,
  EsimDestinationBody,
  EsimDestinationDetail,
  EsimOrder,
  EsimPlan,
  EsimPlanBody,
  EsimSettings,
  EsimStatus,
  EsimUsage,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { conflict, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents } from '../lib/money'
import { iso } from '../lib/time'
import { esimSupplier } from './esimSupplier'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { getUsers, toPublicUser, type UserRow } from './users'

// ---------- settings ----------

/** Support contacts as on travel.etl.co.ls. */
export const ESIM_DEFAULTS: EsimSettings = {
  enabled: true,
  supplierMode: 'mock',
  markupPercent: 0,
  support: { whatsapp: '+26666100100', phone: '100', email: 'roaming@etl.co.ls' },
}

export async function getEsimSettings(q: Queryable): Promise<EsimSettings> {
  const v = (await getSetting<Partial<EsimSettings>>(q, 'esim')) ?? {}
  const s = v.support ?? ESIM_DEFAULTS.support
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : ESIM_DEFAULTS.enabled,
    supplierMode: v.supplierMode === 'live' ? 'live' : 'mock',
    markupPercent: typeof v.markupPercent === 'number' && v.markupPercent >= 0 && v.markupPercent <= 200 ? v.markupPercent : ESIM_DEFAULTS.markupPercent,
    support: {
      whatsapp: s.whatsapp || ESIM_DEFAULTS.support.whatsapp,
      phone: s.phone || ESIM_DEFAULTS.support.phone,
      email: s.email || ESIM_DEFAULTS.support.email,
    },
  }
}

export async function setEsimSettings(q: Queryable, s: EsimSettings): Promise<EsimSettings> {
  await setSetting(q, 'esim', s)
  return getEsimSettings(q)
}

// ---------- rows ----------

interface DestRow {
  id: string; name: string; country_code: string | null; type: EsimDestination['type']; region: string | null; image: string | null
  popular: boolean; enabled: boolean; sort: number
}
interface PlanRow {
  id: string; destination_id: string; name: string; data_mb: number | null; validity_days: number; cost_cents: number | string
  supplier_code: string; enabled: boolean; sort: number
}
interface OrderRow {
  id: string; reference: string; user_id: string; client_id: string; destination_id: string; plan_id: string; destination_name: string
  country_code: string | null; plan_name: string; data_mb: number | null; validity_days: number; amount_cents: number | string
  iccid: string; lpa: string; smdp_address: string; activation_code: string; top_up_of: string | null; status: 'paid' | 'refunded'
  transaction_id: string | null; refunded_by: string | null; refund_reason: string | null; created_at: Date
}

const priceCents = (cost: number | string, markup: number) => Math.round(Number(cost) * (1 + markup / 100))

const toPlan = (p: PlanRow, markup: number): EsimPlan => ({
  id: p.id, destinationId: p.destination_id, name: p.name, dataMb: p.data_mb, validityDays: p.validity_days, price: fromCents(priceCents(p.cost_cents, markup)),
})

function toDestination(d: DestRow, plans: PlanRow[], markup: number): EsimDestination {
  const x: EsimDestination = {
    id: d.id, name: d.name, countryCode: d.country_code, type: d.type, popular: d.popular,
    fromPrice: plans.length ? fromCents(Math.min(...plans.map((p) => priceCents(p.cost_cents, markup)))) : 0,
    planCount: plans.length,
  }
  if (d.region) x.region = d.region
  if (d.image) x.image = d.image
  return x
}

// ---------- catalogue ----------

export async function esimCatalogue(q: Queryable): Promise<EsimCatalogue> {
  const s = await getEsimSettings(q)
  if (!s.enabled) return { destinations: [], support: s.support, airtime: false }
  const dests = await q.query<DestRow>('SELECT * FROM esim_destinations WHERE enabled ORDER BY sort, name')
  const plans = await q.query<PlanRow>('SELECT * FROM esim_plans WHERE enabled ORDER BY sort, cost_cents')
  const by = groupBy(plans, (p) => p.destination_id)
  return {
    destinations: dests.filter((d) => by.get(d.id)?.length).map((d) => toDestination(d, by.get(d.id)!, s.markupPercent)),
    support: s.support,
    airtime: false,
  }
}

export async function esimDestination(q: Queryable, id: string): Promise<EsimDestinationDetail> {
  const s = await getEsimSettings(q)
  const [d] = await q.query<DestRow>('SELECT * FROM esim_destinations WHERE id = $1 AND enabled', [id])
  if (!d || !s.enabled) throw notFound('This destination is not available')
  const plans = await q.query<PlanRow>('SELECT * FROM esim_plans WHERE destination_id = $1 AND enabled ORDER BY sort, cost_cents', [id])
  return { ...toDestination(d, plans, s.markupPercent), plans: plans.map((p) => toPlan(p, s.markupPercent)) }
}

// ---------- orders ----------

const orderBase = (r: OrderRow): EsimOrder => {
  const o: EsimOrder = {
    id: r.id, reference: r.reference, destinationId: r.destination_id, destinationName: r.destination_name, countryCode: r.country_code,
    planName: r.plan_name, dataMb: r.data_mb, validityDays: r.validity_days, amount: fromCents(Number(r.amount_cents)),
    status: r.status === 'refunded' ? 'refunded' : 'ready', iccid: r.iccid, lpa: r.lpa, smdpAddress: r.smdp_address, activationCode: r.activation_code,
    createdAt: iso(r.created_at),
  }
  if (r.top_up_of) o.topUpOf = r.top_up_of
  return o
}

/** Usage and status of one eSIM: its first order plus its top-ups (refunded ones left out). */
async function usageOf(q: Queryable, root: OrderRow, mode: EsimSettings['supplierMode']): Promise<{ usage: EsimUsage; status: EsimStatus }> {
  const group = await q.query<OrderRow>(`SELECT * FROM esim_orders WHERE (id = $1 OR top_up_of = $1) AND status = 'paid'`, [root.id])
  const u = await esimSupplier(mode).usage(root.iccid, group.map((g) => ({ dataMb: g.data_mb, validityDays: g.validity_days, boughtAt: g.created_at })))
  const usage: EsimUsage = { installed: u.installed, usedMb: u.usedMb, remainingMb: u.remainingMb }
  if (u.expiresAt) usage.expiresAt = iso(u.expiresAt)
  const status: EsimStatus = root.status === 'refunded' ? 'refunded'
    : u.expiresAt && u.expiresAt.getTime() < Date.now() ? 'expired'
    : u.remainingMb === 0 ? 'used_up'
    : u.installed ? 'active' : 'ready'
  return { usage, status }
}

async function withUsage(q: Queryable, r: OrderRow, mode: EsimSettings['supplierMode']): Promise<EsimOrder> {
  const o = orderBase(r)
  const rootId = r.top_up_of ?? r.id
  const root = rootId === r.id ? r : (await q.query<OrderRow>('SELECT * FROM esim_orders WHERE id = $1', [rootId]))[0]
  if (!root) return o
  const { usage, status } = await usageOf(q, root, mode)
  o.usage = usage
  o.status = r.status === 'refunded' ? 'refunded' : status
  return o
}

export async function myEsims(q: Queryable, me: UserRow): Promise<EsimOrder[]> {
  const s = await getEsimSettings(q)
  const rows = await q.query<OrderRow>('SELECT * FROM esim_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [me.id])
  return Promise.all(rows.map((r) => withUsage(q, r, s.supplierMode)))
}

export async function myEsim(q: Queryable, me: UserRow, id: string): Promise<EsimOrder> {
  const s = await getEsimSettings(q)
  const [r] = await q.query<OrderRow>('SELECT * FROM esim_orders WHERE id = $1 AND user_id = $2', [id, me.id])
  if (!r) throw notFound('eSIM not found')
  return withUsage(q, r, s.supplierMode)
}

function installText(o: { destinationName: string; planName: string; smdp: string; code: string; reference: string }, support: EsimSettings['support']): string {
  return [
    `Your Travel eSIM for ${o.destinationName} (${o.planName}) is ready. Reference ${o.reference}.`,
    'Install it before you travel, on Wi-Fi: open the app › Travel eSIM › My eSIMs and scan or tap the QR code,',
    `or add it by hand: SM-DP+ address ${o.smdp}, activation code ${o.code}.`,
    'When you arrive, turn on the eSIM line and data roaming for it. Keep your Econet SIM on for calls and SMS.',
    `Help: WhatsApp ${support.whatsapp}, call ${support.phone} or ${support.email}. We will never ask for your QR code.`,
  ].join('\n')
}

export async function buyEsim(ctx: Ctx, me: UserRow, body: EsimBuyBody): Promise<EsimOrder> {
  const [done] = await ctx.db.query<OrderRow>('SELECT * FROM esim_orders WHERE user_id = $1 AND client_id = $2', [me.id, body.clientId])
  const settings = await getEsimSettings(ctx.db)
  if (done) return withUsage(ctx.db, done, settings.supplierMode)
  if (!settings.enabled) throw conflict('Travel eSIM is closed for now')
  const [plan] = await ctx.db.query<PlanRow & { dest_enabled: boolean }>(
    'SELECT p.*, d.enabled AS dest_enabled FROM esim_plans p JOIN esim_destinations d ON d.id = p.destination_id WHERE p.id = $1',
    [body.planId],
  )
  if (!plan || !plan.enabled || !plan.dest_enabled) throw notFound('This plan is no longer available')
  const [dest] = await ctx.db.query<DestRow>('SELECT * FROM esim_destinations WHERE id = $1', [plan.destination_id])
  let root: OrderRow | undefined
  if (body.topUpOf) {
    ;[root] = await ctx.db.query<OrderRow>('SELECT * FROM esim_orders WHERE id = $1 AND user_id = $2 AND top_up_of IS NULL', [body.topUpOf, me.id])
    if (!root) throw notFound('eSIM not found')
    if (root.status === 'refunded') throw conflict('That eSIM was refunded')
    if (root.destination_id !== plan.destination_id) throw validation(`Top up with a ${root.destination_name} plan`)
  }
  const amountCents = priceCents(plan.cost_cents, settings.markupPercent)
  await checkPin(ctx.db, me, body.pin)
  const reference = `ES${randomDigits(10)}`
  const supplier = esimSupplier(settings.supplierMode)
  const emailed = !!(me.email && me.email_verified_at)
  const id = await ctx.tx(async (q, out) => {
    const [dup] = await q.query('SELECT 1 FROM esim_orders WHERE user_id = $1 AND client_id = $2', [me.id, body.clientId])
    if (dup) throw conflict('Already bought')
    const label = `Travel eSIM · ${dest.name} ${plan.name}${root ? ' (top-up)' : ''}`
    const paid = await ctx.ledger.transfer(q, { kind: 'service', fromUserId: me.id, toUserId: null, amountCents, label })
    for (const [userId, cents] of paid.balances) out.balance(userId, cents)
    // Inside the transaction on purpose: if the supplier can't issue it, the payment above is rolled back.
    const issued = await supplier.order({ supplierCode: plan.supplier_code, reference, topUpIccid: root?.iccid })
    // A top-up adds data to the eSIM already on the phone: same QR code and ICCID.
    const sim = root ? { iccid: root.iccid, lpa: root.lpa, smdp: root.smdp_address, code: root.activation_code } : { iccid: issued.iccid, lpa: issued.lpa, smdp: issued.smdpAddress, code: issued.activationCode }
    const orderId = newId()
    await q.query(
      `INSERT INTO esim_orders (id, reference, user_id, client_id, destination_id, plan_id, destination_name, country_code, plan_name, data_mb, validity_days,
         amount_cents, iccid, lpa, smdp_address, activation_code, top_up_of, transaction_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [orderId, reference, me.id, body.clientId, dest.id, plan.id, dest.name, dest.country_code, plan.name, plan.data_mb, plan.validity_days,
        amountCents, sim.iccid, sim.lpa, sim.smdp, sim.code, root?.id ?? null, paid.tx.id],
    )
    out.notify({
      userIds: [me.id],
      category: 'money',
      // The install details go by email like on travel.etl.co.ls; the app shows them too (My eSIMs).
      channels: root ? ['push'] : ['push', 'email'],
      title: root ? `${dest.name} eSIM topped up` : `Your ${dest.name} eSIM is ready`,
      body: root ? `${plan.name} added to your ${dest.name} eSIM (${formatM(amountCents)}). Reference ${reference}.`
        : installText({ destinationName: dest.name, planName: plan.name, smdp: sim.smdp, code: sim.code, reference }, settings.support),
      data: { url: `/esim/order/${orderId}` },
    })
    return { orderId, balance: paid.balances.get(me.id) }
  })
  const order = await myEsim(ctx.db, me, id.orderId)
  order.balance = fromCents(id.balance)
  order.emailed = emailed && !root
  return order
}

// ---------- portal ----------

const toAdminPlan = (p: PlanRow, markup: number, orders: number): AdminEsimPlan => ({
  id: p.id, destinationId: p.destination_id, name: p.name, dataMb: p.data_mb, validityDays: p.validity_days,
  cost: fromCents(Number(p.cost_cents)), price: fromCents(priceCents(p.cost_cents, markup)), supplierCode: p.supplier_code, enabled: p.enabled, sort: p.sort, orders,
})

export async function adminEsim(q: Queryable): Promise<AdminEsimOverview> {
  const settings = await getEsimSettings(q)
  const dests = await q.query<DestRow>('SELECT * FROM esim_destinations ORDER BY sort, name')
  const plans = await q.query<PlanRow>('SELECT * FROM esim_plans ORDER BY sort, cost_cents')
  const counts = new Map((await q.query<{ plan_id: string; n: number }>(`SELECT plan_id, count(*)::int AS n FROM esim_orders WHERE status = 'paid' GROUP BY plan_id`)).map((r) => [r.plan_id, r.n]))
  const by = groupBy(plans, (p) => p.destination_id)
  const destinations: AdminEsimDestination[] = dests.map((d) => {
    const x: AdminEsimDestination = {
      id: d.id, name: d.name, countryCode: d.country_code, type: d.type, popular: d.popular, enabled: d.enabled, sort: d.sort,
      plans: (by.get(d.id) ?? []).map((p) => toAdminPlan(p, settings.markupPercent, counts.get(p.id) ?? 0)),
    }
    if (d.region) x.region = d.region
    if (d.image) x.image = d.image
    return x
  })
  const rows = await q.query<OrderRow>('SELECT * FROM esim_orders ORDER BY created_at DESC LIMIT 200')
  const users = await getUsers(q, rows.map((r) => r.user_id))
  const orders: AdminEsimOrder[] = await Promise.all(rows.map(async (r) => {
    const o: AdminEsimOrder = { ...(await withUsage(q, r, settings.supplierMode)), user: toPublicUser(users.get(r.user_id)!) }
    if (r.refunded_by) o.refundedBy = r.refunded_by
    if (r.refund_reason) o.refundReason = r.refund_reason
    return o
  }))
  const [k] = await q.query<{ orders: number; revenue: string | number; refunds: number; buyers: number }>(
    `SELECT count(*) FILTER (WHERE status = 'paid')::int AS orders, COALESCE(sum(amount_cents) FILTER (WHERE status = 'paid'), 0) AS revenue,
            count(*) FILTER (WHERE status = 'refunded')::int AS refunds, count(DISTINCT user_id) FILTER (WHERE status = 'paid')::int AS buyers
     FROM esim_orders`,
  )
  const top = await q.query<{ name: string; orders: number; revenue: string | number }>(
    `SELECT destination_name AS name, count(*)::int AS orders, sum(amount_cents) AS revenue FROM esim_orders WHERE status = 'paid'
     GROUP BY destination_name ORDER BY count(*) DESC, sum(amount_cents) DESC LIMIT 5`,
  )
  return {
    settings,
    destinations,
    orders,
    kpis: {
      orders: k.orders, revenue: fromCents(Number(k.revenue)), refunds: k.refunds, buyers: k.buyers,
      topDestinations: top.map((t) => ({ name: t.name, orders: t.orders, revenue: fromCents(Number(t.revenue)) })),
    },
  }
}

function cleanDestination(b: EsimDestinationBody) {
  const name = b.name.trim()
  if (name.length < 2 || name.length > 60) throw validation('The name is 2 to 60 characters')
  const cc = b.type === 'local' ? (b.countryCode ?? '').trim().toUpperCase() : null
  if (b.type === 'local' && !/^[A-Z]{2}$/.test(cc ?? '')) throw validation('A country needs its 2-letter code (e.g. ZA)')
  const image = b.image?.trim() || null
  if (image && !/^https:\/\//.test(image)) throw validation('The picture must be an https:// link')
  return { name, cc, region: b.region?.trim() || null, image }
}

export async function saveEsimDestination(q: Queryable, id: string | null, b: EsimDestinationBody): Promise<string> {
  const c = cleanDestination(b)
  if (id) {
    const r = await q.query('UPDATE esim_destinations SET name = $2, country_code = $3, type = $4, region = $5, image = $6, popular = $7, enabled = $8, sort = $9 WHERE id = $1 RETURNING id',
      [id, c.name, c.cc, b.type, c.region, c.image, !!b.popular, b.enabled, b.sort ?? 0])
    if (!r.length) throw notFound('Destination not found')
    return id
  }
  const newDest = `esd-${newId().slice(0, 10).toLowerCase()}`
  await q.query('INSERT INTO esim_destinations (id, name, country_code, type, region, image, popular, enabled, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [newDest, c.name, c.cc, b.type, c.region, c.image, !!b.popular, b.enabled, b.sort ?? 0])
  return newDest
}

export async function deleteEsimDestination(q: Queryable, id: string): Promise<DestRow> {
  const [d] = await q.query<DestRow>('DELETE FROM esim_destinations WHERE id = $1 RETURNING *', [id])
  if (!d) throw notFound('Destination not found')
  return d
}

function cleanPlan(b: EsimPlanBody) {
  const name = b.name.trim()
  if (name.length < 2 || name.length > 60) throw validation('The plan name is 2 to 60 characters')
  if (b.dataMb !== null && !(Number.isInteger(b.dataMb) && b.dataMb > 0 && b.dataMb <= 1_000_000)) throw validation('Data is in MB (e.g. 1024 for 1 GB), or unlimited')
  if (!(Number.isInteger(b.validityDays) && b.validityDays >= 1 && b.validityDays <= 365)) throw validation('Validity is 1 to 365 days')
  const cost = Math.round(b.cost * 100)
  if (!(cost > 0 && cost <= 5_000_000)) throw validation('Enter the supplier price in Maloti')
  const code = b.supplierCode.trim()
  if (!code || code.length > 80) throw validation("Enter the supplier's plan code")
  return { name, cost, code }
}

export async function saveEsimPlan(q: Queryable, destinationId: string, planId: string | null, b: EsimPlanBody): Promise<string> {
  const c = cleanPlan(b)
  if (planId) {
    const r = await q.query('UPDATE esim_plans SET name = $2, data_mb = $3, validity_days = $4, cost_cents = $5, supplier_code = $6, enabled = $7, sort = $8 WHERE id = $1 RETURNING id',
      [planId, c.name, b.dataMb, b.validityDays, c.cost, c.code, b.enabled, b.sort ?? 0])
    if (!r.length) throw notFound('Plan not found')
    return planId
  }
  const [d] = await q.query('SELECT 1 FROM esim_destinations WHERE id = $1', [destinationId])
  if (!d) throw notFound('Destination not found')
  const id = `esp-${newId().slice(0, 10).toLowerCase()}`
  await q.query('INSERT INTO esim_plans (id, destination_id, name, data_mb, validity_days, cost_cents, supplier_code, enabled, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [id, destinationId, c.name, b.dataMb, b.validityDays, c.cost, c.code, b.enabled, b.sort ?? 0])
  return id
}

export async function deleteEsimPlan(q: Queryable, planId: string): Promise<PlanRow> {
  const [p] = await q.query<PlanRow>('DELETE FROM esim_plans WHERE id = $1 RETURNING *', [planId])
  if (!p) throw notFound('Plan not found')
  return p
}

/**
 * Money back for an eSIM order: only while the eSIM isn't installed, or for a top-up whose data wasn't touched (what
 * was used is covered by the other plans). The first order of an eSIM needs its top-ups refunded first.
 */
export async function refundEsim(ctx: Ctx, adminEmail: string, id: string, reason: string): Promise<OrderRow> {
  const why = reason.trim()
  if (why.length < 3) throw validation('Give the reason for the refund')
  const settings = await getEsimSettings(ctx.db)
  return ctx.tx(async (q, out) => {
    const [r] = await q.query<OrderRow>('SELECT * FROM esim_orders WHERE id = $1 FOR UPDATE', [id])
    if (!r) throw notFound('Order not found')
    if (r.status === 'refunded') throw conflict('Already refunded')
    const rootId = r.top_up_of ?? r.id
    const [root] = await q.query<OrderRow>('SELECT * FROM esim_orders WHERE id = $1', [rootId])
    const { usage } = await usageOf(q, root, settings.supplierMode)
    if (!r.top_up_of) {
      const [open] = await q.query(`SELECT 1 FROM esim_orders WHERE top_up_of = $1 AND status = 'paid'`, [r.id])
      if (open) throw conflict('Refund its top-ups first')
      if (usage.installed) throw conflict('The eSIM is already installed: it can no longer be refunded')
    } else if (usage.installed) {
      const group = await q.query<OrderRow>(`SELECT * FROM esim_orders WHERE (id = $1 OR top_up_of = $1) AND status = 'paid' AND id <> $2`, [rootId, r.id])
      const others = group.some((g) => g.data_mb === null) ? Infinity : group.reduce((a, g) => a + (g.data_mb ?? 0), 0)
      if (r.data_mb === null || usage.usedMb > others) throw conflict('The data on this top-up is already being used')
    }
    const back = await ctx.ledger.transfer(q, { kind: 'service', fromUserId: null, toUserId: r.user_id, amountCents: Number(r.amount_cents), label: `Travel eSIM refund · ${r.reference}` })
    for (const [userId, cents] of back.balances) out.balance(userId, cents)
    await q.query(`UPDATE esim_orders SET status = 'refunded', refund_transaction_id = $2, refunded_by = $3, refund_reason = $4, refunded_at = now() WHERE id = $1`,
      [id, back.tx.id, adminEmail, why])
    out.notify({
      userIds: [r.user_id], category: 'money', title: 'Travel eSIM refunded',
      body: `${formatM(Number(r.amount_cents))} for your ${r.destination_name} eSIM (${r.plan_name}) is back in your wallet. Reference ${r.reference}.`,
      data: { url: `/esim/order/${r.id}` },
    })
    return r
  })
}

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x])
  return m
}
