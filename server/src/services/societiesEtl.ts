// Mekhatlo served from ETL's societies system (gateways/etlSocieties.ts), behind the same contract as the local
// societies (shared/api.ts "Society"), so the app's screens stay the same. ETL holds the societies, members,
// balances, money in and payouts. Each ETL society gets a local row (linked by its number) the first time a member
// opens Mekhatlo, so chats, loans, applications, the kind and the monthly amount still attach to it.
//
// Roles: ETL "0" = member; "1" and "2" = executives (signatories here). Payout approvals send the PIN the executive
// types to ETL (by default the Mekhatlo PIN ETL's system keeps); it is never stored or logged here.
import type {
  AddSocietyMemberBody,
  MoneyResult,
  PublicUser,
  SocietyContributionBody,
  SocietyDetail,
  SocietyMember,
  SocietyRole,
  SocietySummary,
  SocietyTransfer,
  SocietyTransferBody,
} from '../../../shared/api'
import { SOCIETY_APPROVAL_HOURS, toMsisdn } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, forbidden, notFound, validation } from '../errors'
import { EtlSocietiesError, etlNumber, type EtlMember, type EtlSocietiesApi } from '../gateways/etlSocieties'
import { newId } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import { checkPin } from './pins'
import type { SocietyRow } from './societies'
import { getUsers, requireByNumberOrUsername, toPublicUser, type UserRow } from './users'

/** Payout approvals ETL wants: placeholder until ETL says how many executives must approve. */
const ETL_APPROVALS = 2

export const etlRole = (role: string): SocietyRole => (role === '1' || role === '2' ? 'signatory' : 'member')
const plus266 = (local: string) => toMsisdn(local) ?? `+266${local}`

/** Any failure talking to ETL, as a message people can act on. */
async function etl<T>(ctx: Ctx, what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    ctx.log.warn({ err: (err as Error).message, what }, 'ETL societies call failed')
    if (err instanceof EtlSocietiesError && err.status >= 400 && err.status < 500) {
      let message = ''
      try {
        message = String((JSON.parse(err.body) as { message?: string }).message ?? '')
      } catch {
        message = ''
      }
      throw new AppError('VALIDATION', message && message.length < 160 ? message : `Mekhatlo refused this (${what}). Check the details and try again`)
    }
    throw new AppError('UNKNOWN', 'Mekhatlo isn’t answering right now. Try again in a moment')
  }
}

/** Payments, payouts and member changes reach ETL's live system only where the server allows it (ETL_SOCIETIES_ALLOW_WRITES). */
function requireWrites(ctx: Ctx) {
  if (ctx.config.etlSocieties && !ctx.config.etlSocieties.allowWrites) {
    throw new AppError('FORBIDDEN', 'Changes to Mekhatlo are switched off on this server: you can see your societies, but not pay or change them here')
  }
}

// ---------- linking ETL societies to local rows ----------

type LinkedRow = SocietyRow & { etl_number: string; etl_balance_cents: number | null; etl_member_count: number | null }

async function linkSociety(q: Queryable, s: { societyNumber: string; societyName: string; societyId: string; merchantCode: string; balance: number; numberOfMembers: number }): Promise<string> {
  const balance = Math.round(s.balance * 100)
  const [byNumber] = await q.query<{ id: string }>('SELECT id FROM societies WHERE etl_number = $1', [s.societyNumber])
  // A local society with the same code and no link yet (registered here first) becomes the ETL one.
  const [byCode] = byNumber ? [] : await q.query<{ id: string }>('SELECT id FROM societies WHERE code = $1 AND etl_number IS NULL', [s.societyNumber])
  const id = byNumber?.id ?? byCode?.id
  if (id) {
    await q.query(
      `UPDATE societies SET etl_number = $2, etl_society_id = $3, etl_merchant_code = $4, etl_balance_cents = $5, etl_member_count = $6,
         name = $7, etl_synced_at = now() WHERE id = $1`,
      [id, s.societyNumber, s.societyId, s.merchantCode, balance, s.numberOfMembers, s.societyName || 'Society'],
    )
    return id
  }
  const walletId = newId()
  const newIdValue = newId()
  const name = s.societyName || `Society ${s.societyNumber}`
  // The local wallet holds no money for an ETL society (ETL's merchant account does); it only satisfies the schema.
  await q.query(`INSERT INTO users (id, msisdn, name, role, kind, official, business_name, kyc_tier) VALUES ($1, NULL, $2, 'merchant', 'system', false, $2, 2)`, [walletId, name])
  await q.query(
    `INSERT INTO societies (id, code, name, wallet_user_id, approvals_required, kind, loans_enabled, etl_number, etl_society_id, etl_merchant_code,
       etl_balance_cents, etl_member_count, etl_synced_at)
     VALUES ($1, $2, $3, $4, $5, 'society', false, $2, $6, $7, $8, $9, now())`,
    [newIdValue, s.societyNumber, name, walletId, ETL_APPROVALS, s.societyId, s.merchantCode, balance, s.numberOfMembers],
  )
  return newIdValue
}

/** Brings my ETL societies and my role in each into the local rows; returns them with my role. */
async function syncMine(ctx: Ctx, api: EtlSocietiesApi, me: UserRow): Promise<{ id: string; role: SocietyRole }[]> {
  if (!me.msisdn) return []
  const memberships = (await etl(ctx, 'your societies', () => api.societiesOf(me.msisdn!))).filter((m) => m.status === '1' && m.society.societyNumber)
  return ctx.db.tx(async (q) => {
    const mine: { id: string; role: SocietyRole }[] = []
    for (const m of memberships) {
      const id = await linkSociety(q, m.society)
      const role = etlRole(m.role)
      await q.query(
        `INSERT INTO society_members (society_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (society_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [id, me.id, role],
      )
      mine.push({ id, role })
    }
    // ETL societies I'm no longer in.
    await q.query(
      `DELETE FROM society_members m USING societies s WHERE m.society_id = s.id AND m.user_id = $1 AND s.etl_number IS NOT NULL AND NOT (s.id = ANY($2))`,
      [me.id, mine.map((x) => x.id)],
    )
    return mine
  })
}

async function linked(q: Queryable, id: string): Promise<LinkedRow> {
  const [s] = await q.query<LinkedRow>(`SELECT s.*, 0 AS balance_cents FROM societies s WHERE s.id = $1 AND s.etl_number IS NOT NULL`, [id])
  if (!s) throw notFound('Society not found')
  return s
}

/** My role from ETL's member list (fresh), or not found when I'm not an active member. */
async function myRole(ctx: Ctx, me: UserRow, members: EtlMember[]): Promise<SocietyRole> {
  const m = members.find((x) => x.msisdn === etlNumber(me.msisdn ?? '') && x.status === '1')
  if (!m) throw notFound('Society not found')
  return etlRole(m.role)
}

/** ETL members as people: our users where the number has a wallet here, else a person known only to ETL. */
async function people(q: Queryable, numbers: string[], members: EtlMember[]): Promise<Map<string, PublicUser>> {
  const msisdns = [...new Set(numbers.filter(Boolean).map(plus266))]
  const rows = msisdns.length ? await q.query<UserRow>(`SELECT * FROM users WHERE msisdn = ANY($1) AND kind = 'person'`, [msisdns]) : []
  const out = new Map<string, PublicUser>()
  for (const u of rows) out.set(etlNumber(u.msisdn!), toPublicUser(u))
  for (const n of numbers) {
    if (!n || out.has(n)) continue
    const m = members.find((x) => x.msisdn === n)
    out.set(n, { id: m ? `etl-${m.memberId}` : `etl-n${n}`, msisdn: plus266(n), name: m ? `${m.firstName} ${m.lastName}`.trim() || plus266(n) : plus266(n), role: 'customer' })
  }
  return out
}

/** "2026-12-14 19:29:11.5" (Maseru) → ISO. */
const etlTime = (s: string) => {
  if (!s) return new Date().toISOString()
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T').slice(0, 23)}+02:00`)
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString()
}

const maseruMonth = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 7)

// ---------- members' view ----------

export async function etlMySocieties(ctx: Ctx, api: EtlSocietiesApi, me: UserRow): Promise<SocietySummary[]> {
  const mine = await syncMine(ctx, api, me)
  const out: SocietySummary[] = []
  for (const { id, role } of mine) {
    const s = await linked(ctx.db, id)
    const awaiting = role === 'signatory' ? (await etl(ctx, 'payouts to approve', () => api.pendings(s.etl_number, me.msisdn!))).filter((p) => p.status === '0').length : 0
    out.push({
      id: s.id,
      code: s.etl_number,
      name: s.name,
      kind: s.kind,
      ...(s.contribution_cents ? { contribution: fromCents(Number(s.contribution_cents)) } : {}),
      balance: fromCents(Number(s.etl_balance_cents ?? 0)),
      myRole: role,
      memberCount: s.etl_member_count ?? 0,
      awaitingMe: awaiting,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function etlSocietyDetail(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string): Promise<SocietyDetail> {
  const s = await linked(ctx.db, id)
  const [members, history] = await Promise.all([
    etl(ctx, 'members', () => api.members(s.etl_number)),
    etl(ctx, 'transactions', () => api.societyHistory(s.etl_number)),
  ])
  const role = await myRole(ctx, me, members)
  const pendings = role === 'signatory' ? (await etl(ctx, 'payouts to approve', () => api.pendings(s.etl_number, me.msisdn!))).filter((p) => p.status === '0') : []
  const active = members.filter((m) => m.status === '1')
  const who = await people(ctx.db, [...active.map((m) => m.msisdn), ...history.map((t) => t.msisdn), ...pendings.map((p) => p.recipientMsisdn)], members)

  // A monthly amount (set here, not in ETL): who has paid at least that much this Maseru month.
  let paid: Set<string> | null = null
  if (s.contribution_cents) {
    const month = maseruMonth()
    const sums = new Map<string, number>()
    for (const t of history) {
      if (t.type !== 'Payment' || t.status !== '1' || !etlTime(t.at).startsWith(month)) continue
      sums.set(t.msisdn, (sums.get(t.msisdn) ?? 0) + Math.round(t.amount * 100))
    }
    paid = new Set([...sums].filter(([, c]) => c >= Number(s.contribution_cents)).map(([n]) => n))
  }
  const memberList: SocietyMember[] = active
    .map((m) => ({ user: who.get(m.msisdn)!, role: etlRole(m.role), addedAt: m.since ? etlTime(m.since) : iso(s.created_at), ...(paid ? { paidThisMonth: paid.has(m.msisdn) } : {}) }))
    .sort((a, b) => (a.role === b.role ? a.user.name.localeCompare(b.user.name) : a.role === 'signatory' ? -1 : 1))

  const unknownExec: PublicUser = { id: 'etl-executive', msisdn: '', name: 'An executive', role: 'customer' }
  const transfers: SocietyTransfer[] = pendings.map((p) => ({
    id: `etl-${s.etl_number}-${p.requestId}`,
    reference: p.reference,
    to: who.get(p.recipientMsisdn)!,
    amount: p.amount,
    ...(p.message ? { note: p.message } : {}),
    status: 'pending',
    requestedBy: unknownExec,
    approvals: [],
    approvalsRequired: ETL_APPROVALS,
    createdAt: etlTime(p.at),
    expiresAt: new Date(Date.parse(etlTime(p.at)) + SOCIETY_APPROVAL_HOURS * 3600_000).toISOString(),
    canDecide: true,
  }))
  const recent = history
    .filter((t) => t.status === '1')
    .sort((a, b) => etlTime(b.at).localeCompare(etlTime(a.at)))
    .slice(0, 20)
    .map((t, i) => ({
      id: `etl-${s.etl_number}-${i}-${t.at}`,
      reference: '',
      amount: t.type === 'Withdrawal' ? -t.amount : t.amount,
      label: t.type === 'Withdrawal' ? 'Payout' : 'Contribution',
      who: who.get(t.msisdn)?.name ?? plus266(t.msisdn),
      at: etlTime(t.at),
    }))
  return {
    id: s.id,
    code: s.etl_number,
    name: s.name,
    kind: s.kind,
    ...(s.contribution_cents ? { contribution: fromCents(Number(s.contribution_cents)) } : {}),
    balance: fromCents(Number(s.etl_balance_cents ?? 0)),
    myRole: role,
    memberCount: active.length,
    awaitingMe: pendings.length,
    approvalsRequired: ETL_APPROVALS,
    members: memberList,
    transfers,
    recent,
    source: 'etl',
    approvalPin: ctx.config.etlSocieties?.approvalPin ?? 'mekhatlo',
  }
}

async function requireExecutive(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, s: LinkedRow): Promise<EtlMember[]> {
  const members = await etl(ctx, 'members', () => api.members(s.etl_number))
  if ((await myRole(ctx, me, members)) !== 'signatory') throw forbidden('Only the society’s executives can do this')
  return members
}

/** A number or @username → the local 8-digit number ETL uses. */
async function numberOf(q: Queryable, to: string): Promise<{ local: string; user: UserRow | null }> {
  const asNumber = toMsisdn(to)
  if (asNumber) {
    const [u] = await q.query<UserRow>(`SELECT * FROM users WHERE msisdn = $1 AND kind = 'person'`, [asNumber])
    return { local: etlNumber(asNumber), user: u ?? null }
  }
  const u = await requireByNumberOrUsername(q, to)
  if (!u.msisdn) throw validation('Choose a person with an EcoCash number')
  return { local: etlNumber(u.msisdn), user: u }
}

// ---------- executives: members ----------

export async function etlAddMember(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string, body: AddSocietyMemberBody): Promise<SocietyDetail> {
  requireWrites(ctx)
  const s = await linked(ctx.db, id)
  const members = await requireExecutive(ctx, api, me, s)
  const { local, user } = await numberOf(ctx.db, body.to)
  if (members.some((m) => m.msisdn === local && m.status === '1' && etlRole(m.role) === (body.role ?? 'member'))) throw validation('This person is already in the society')
  await etl(ctx, 'adding the member', () => api.addMember(s.etl_number, local, body.role === 'signatory' ? '1' : '0', me.msisdn!))
  if (user) {
    await ctx.tx(async (_q, out) => {
      out.notify({ userIds: [user.id], category: 'money', title: s.name, body: `${me.name} added you to ${s.name} (society ${s.etl_number}). Open Mekhatlo to see it.`, data: { screen: 'society' } })
    })
  }
  return etlSocietyDetail(ctx, api, me, id)
}

export async function etlRemoveMember(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string, userId: string): Promise<SocietyDetail> {
  requireWrites(ctx)
  const s = await linked(ctx.db, id)
  const members = await requireExecutive(ctx, api, me, s)
  let local: string | null = null
  if (userId.startsWith('etl-')) local = members.find((m) => `etl-${m.memberId}` === userId)?.msisdn ?? (userId.startsWith('etl-n') ? userId.slice(5) : null)
  else {
    const users = await getUsers(ctx.db, [userId])
    const u = users.get(userId)
    local = u?.msisdn ? etlNumber(u.msisdn) : null
  }
  if (!local || !members.some((m) => m.msisdn === local && m.status === '1')) throw notFound('That person is not a member')
  await etl(ctx, 'removing the member', () => api.removeMember(s.etl_number, local!, me.msisdn!))
  return etlSocietyDetail(ctx, api, me, id)
}

/** Executives remind members with a wallet here who haven't paid this month's amount. */
export async function etlRemindUnpaid(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string): Promise<{ reminded: number }> {
  const s = await linked(ctx.db, id)
  await requireExecutive(ctx, api, me, s)
  if (!s.contribution_cents) throw validation('This society has no monthly contribution')
  const d = await etlSocietyDetail(ctx, api, me, id)
  const unpaid = d.members.filter((m) => !m.paidThisMonth && !m.user.id.startsWith('etl-') && m.user.id !== me.id).map((m) => m.user.id)
  if (unpaid.length) {
    await ctx.tx(async (_q, out) => {
      out.notify({ userIds: unpaid, category: 'money', title: s.name, body: `${me.name} reminds you: this month's ${formatM(Number(s.contribution_cents))} is due. Pay in from Mekhatlo.`, data: { screen: 'society' } })
    })
  }
  return { reminded: unpaid.length }
}

// ---------- money in ----------

const POLL_TRIES = 6
/** How long to wait between looks for the payment result (tests set 0). */
export const etlTiming = { pollMs: 1500 }

/**
 * Pays into the society through ETL (pinless: ETL takes it from the member's EcoCash wallet). The app's PIN confirms
 * it first. ETL reports the result in its payments list; we look for it a few times, and say "sent" if it isn't there yet.
 */
export async function etlContribute(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string, body: SocietyContributionBody): Promise<MoneyResult> {
  requireWrites(ctx)
  const s = await linked(ctx.db, id)
  const [mine] = await ctx.db.query('SELECT 1 FROM society_members WHERE society_id = $1 AND user_id = $2', [id, me.id])
  if (!mine || !me.msisdn) throw notFound('Society not found')
  const amountCents = paymentCents(body.amount)
  await checkPin(ctx.db, me, body.pin)
  const reference = api.reference(me.msisdn)
  await ctx.db.query('INSERT INTO etl_society_payments (reference, society_id, user_id, amount_cents) VALUES ($1, $2, $3, $4)', [reference, id, me.id, amountCents])
  try {
    await etl(ctx, 'the payment', () => api.payIn(s.etl_number, me.msisdn!, amountCents / 100, reference))
  } catch (err) {
    await ctx.db.query(`UPDATE etl_society_payments SET status = 'failed', message = $2 WHERE reference = $1`, [reference, (err as Error).message.slice(0, 200)])
    throw err
  }

  let status: 'sent' | 'paid' | 'failed' = 'sent'
  let message = ''
  for (let i = 0; i < POLL_TRIES && status === 'sent'; i++) {
    if (etlTiming.pollMs) await new Promise((r) => setTimeout(r, etlTiming.pollMs))
    const found = (await api.paymentsBy(me.msisdn).catch(() => [])).find((p) => p.reference === reference)
    if (found) {
      status = found.status === '1' ? 'paid' : 'failed'
      message = found.message
    }
  }
  await ctx.db.query('UPDATE etl_society_payments SET status = $2, message = $3 WHERE reference = $1', [reference, status, message || null])
  if (status === 'failed') {
    if (/insufficient/i.test(message)) throw new AppError('INSUFFICIENT_FUNDS', 'Not enough money in your EcoCash wallet for this payment')
    throw new AppError('VALIDATION', `The payment didn’t go through: ${message || 'Mekhatlo refused it'}`)
  }
  return {
    balance: fromCents(Number(me.balance_cents)),
    transaction: {
      id: reference,
      reference,
      kind: 'merchant',
      amount: -amountCents / 100,
      counterpartyName: s.name,
      description: status === 'paid' ? `${s.name} · contribution` : `${s.name} · contribution (sent, waiting for Mekhatlo)`,
      createdAt: new Date().toISOString(),
    },
  }
}

// ---------- executives: payouts ----------

export async function etlCreateTransfer(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, id: string, body: SocietyTransferBody): Promise<SocietyTransfer> {
  requireWrites(ctx)
  const s = await linked(ctx.db, id)
  await requireExecutive(ctx, api, me, s)
  const amountCents = paymentCents(body.amount)
  if (amountCents > Number(s.etl_balance_cents ?? 0)) throw validation(`The society has ${formatM(Number(s.etl_balance_cents ?? 0))}`)
  const { local, user } = await numberOf(ctx.db, body.to)
  await checkPin(ctx.db, me, body.pin)
  const reference = api.reference(me.msisdn!)
  const ok = await etl(ctx, 'the payout request', () => api.requestPayout(s.etl_number, local, me.msisdn!, amountCents / 100, reference))
  if (!ok) throw new AppError('VALIDATION', 'Mekhatlo didn’t accept this payout request. Check the number and amount')
  const now = new Date()
  return {
    id: `etl-${s.etl_number}-${reference}`,
    reference,
    to: user ? toPublicUser(user) : { id: `etl-n${local}`, msisdn: plus266(local), name: plus266(local), role: 'customer' },
    amount: amountCents / 100,
    ...(body.note?.trim() ? { note: body.note.trim().slice(0, 60) } : {}),
    status: 'pending',
    requestedBy: toPublicUser(me),
    approvals: [{ user: toPublicUser(me), at: now.toISOString() }],
    approvalsRequired: ETL_APPROVALS,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SOCIETY_APPROVAL_HOURS * 3600_000).toISOString(),
  }
}

/** transferId: etl-<society number>-<ETL request id>. */
export async function etlDecideTransfer(ctx: Ctx, api: EtlSocietiesApi, me: UserRow, transferId: string, approve: boolean, pin: string): Promise<SocietyTransfer> {
  requireWrites(ctx)
  const m = /^etl-(\d+)-(.+)$/.exec(transferId)
  if (!m) throw notFound('Payment not found')
  const [number, requestId] = [m[1], m[2]]
  const [row] = await ctx.db.query<{ id: string }>('SELECT id FROM societies WHERE etl_number = $1', [number])
  if (!row) throw notFound('Payment not found')
  const s = await linked(ctx.db, row.id)
  await requireExecutive(ctx, api, me, s)
  const pending = (await etl(ctx, 'payouts to approve', () => api.pendings(number, me.msisdn!))).find((p) => p.requestId === requestId)
  if (!pending || pending.status !== '0') throw new AppError('CONFLICT', 'This payout is no longer waiting for approval')
  if (!/^\d{4,6}$/.test(pin)) throw validation('Enter your PIN')
  if ((ctx.config.etlSocieties?.approvalPin ?? 'mekhatlo') === 'ecocash') await checkPin(ctx.db, me, pin)
  await etl(ctx, approve ? 'the approval' : 'the rejection', () => api.decidePayout(me.msisdn!, requestId, pin, approve, pending.reference))
  const still = (await api.pendings(number, me.msisdn!).catch(() => [])).find((p) => p.requestId === requestId && p.status === '0')
  const who = await people(ctx.db, [pending.recipientMsisdn], [])
  return {
    id: transferId,
    reference: pending.reference,
    to: who.get(pending.recipientMsisdn)!,
    amount: pending.amount,
    status: still ? 'pending' : approve ? 'paid' : 'rejected',
    requestedBy: { id: 'etl-executive', msisdn: '', name: 'An executive', role: 'customer' },
    approvals: approve ? [{ user: toPublicUser(me), at: new Date().toISOString() }] : [],
    ...(approve ? {} : { rejectedBy: toPublicUser(me) }),
    approvalsRequired: ETL_APPROVALS,
    createdAt: etlTime(pending.at),
    expiresAt: new Date(Date.parse(etlTime(pending.at)) + SOCIETY_APPROVAL_HOURS * 3600_000).toISOString(),
  }
}
