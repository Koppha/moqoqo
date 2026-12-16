// Share & earn (referrals). Contract: shared/api.ts "Share & earn". Each customer has a share code; a new customer
// who enters it (or who joined through an SMS invite, services/friends.ts) is that person's referral. When the friend
// qualifies — on joining, or on a first payment of at least minPayment (hooked into every ledger transfer, context.ts)
// — the referrer gets their reward and the friend a welcome reward, in points (EcoCash Rewards) or cash into the
// wallet (ledger kind 'loyalty', funded by ETL). A monthly limit per referrer guards against abuse.
import { randomInt } from 'node:crypto'
import type { Referral, ReferralHome, ReferralReward, ReferralSettings, ReferralStatus, ReferralSummary } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import type { TransactionRow, TransferInput, TransferResult } from '../ecocash/index'
import { AppError, conflict, notFound, validation } from '../errors'
import { newId } from '../lib/crypto'
import { formatM, fromCents } from '../lib/money'
import { iso } from '../lib/time'
import type { Outbox } from '../realtime/outbox'
import { getContactSettings } from './feedback'
import { addEntry, getLoyaltySettings } from './loyalty'
import { getSetting, setSetting } from './maintenance'
import { displayName, getUsers, toPublicUser, type UserRow } from './users'

export const DEFAULT_REFERRALS: ReferralSettings = {
  enabled: true,
  referrer: { kind: 'points', amount: 200 },
  friend: { kind: 'points', amount: 100 },
  trigger: 'first_payment',
  minPayment: 10,
  claimDays: 14,
  monthlyCap: 10,
  message: {
    en: 'I use EcoCash Super App to pay, send money and split bills. Join with my code {code} and we both get a reward: {link}',
    st: 'Ke sebelisa EcoCash Super App ho lefa, ho romela chelete le ho arola likoloto. Kena ka khoutu ea ka {code} ’me re tla fumana moputso ka bobeli: {link}',
  },
}

/** Payments that count as the friend's first payment (the same ones that earn points). */
const QUALIFYING = new Set<TransactionRow['kind']>(['merchant', 'tap', 'qr', 'bill', 'service', 'ecosure', 'send', 'request', 'mpho', 'market'])
/** No 0/O or 1/I/L, so a code read aloud or typed is hard to get wrong. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const LESOTHO_MONTH = `date_trunc('month', (now() AT TIME ZONE 'UTC') + interval '2 hours')`

/** Pays cash inside the caller's database transaction (ctx.ledger.transfer bound to its Queryable). */
export type Pay = (input: TransferInput) => Promise<TransferResult>

export async function getReferralSettings(q: Queryable): Promise<ReferralSettings> {
  const s = await getSetting<Partial<ReferralSettings>>(q, 'referrals')
  return { ...DEFAULT_REFERRALS, ...(s ?? {}), message: { ...DEFAULT_REFERRALS.message, ...(s?.message ?? {}) } }
}

export async function setReferralSettings(q: Queryable, s: ReferralSettings): Promise<ReferralSettings> {
  if (!s.message.en.includes('{code}')) throw validation('The share message needs {code}, so friends see the code')
  if (s.referrer.kind === 'cash' && s.referrer.amount > 1000) throw validation('A cash reward over M1,000 looks like a mistake')
  if (s.friend.kind === 'cash' && s.friend.amount > 1000) throw validation('A cash reward over M1,000 looks like a mistake')
  for (const r of [s.referrer, s.friend]) if (r.kind === 'points' && !Number.isInteger(r.amount)) throw validation('Points must be whole numbers')
  await setSetting(q, 'referrals', s)
  return getReferralSettings(q)
}

const isCustomer = (u: Pick<UserRow, 'role' | 'kind'>) => u.role === 'customer' && u.kind === 'person'

/** My share code, made on first use. */
export async function codeFor(q: Queryable, userId: string): Promise<string> {
  const [have] = await q.query<{ code: string }>('SELECT code FROM referral_codes WHERE user_id = $1', [userId])
  if (have) return have.code
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
    const rows = await q.query<{ code: string }>(
      'INSERT INTO referral_codes (user_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING code',
      [userId, code],
    )
    if (rows.length) return rows[0].code
    const [raced] = await q.query<{ code: string }>('SELECT code FROM referral_codes WHERE user_id = $1', [userId])
    if (raced) return raced.code
  }
  throw new Error('could not make a share code')
}

const describe = (r: ReferralReward) => (r.kind === 'cash' ? formatM(Math.round(r.amount * 100)) : `${r.amount.toLocaleString('en')} points`)

async function give(q: Queryable, out: Outbox | undefined, pay: Pay, userId: string, r: ReferralReward, label: string, key: string, expiryMonths: number): Promise<void> {
  if (!(r.amount > 0)) return
  if (r.kind === 'points') {
    await addEntry(q, { userId, kind: 'bonus', points: Math.floor(r.amount), label, milestoneKey: key }, expiryMonths)
    return
  }
  const result = await pay({ kind: 'loyalty', fromUserId: null, toUserId: userId, amountCents: Math.round(r.amount * 100), label: `Share & earn · ${label}` })
  for (const [uid, cents] of result.balances) out?.balance(uid, cents)
}

/** The friend qualified: rewards both (the referrer up to the monthly limit). Inside a database transaction. */
async function reward(q: Queryable, out: Outbox | undefined, pay: Pay, referral: { id: string; referrer_id: string; friend_id: string }, s: ReferralSettings): Promise<void> {
  // Locks the row, so the same referral is never rewarded twice.
  const [still] = await q.query<{ id: string }>(`SELECT id FROM referrals WHERE id = $1 AND status = 'pending' FOR UPDATE`, [referral.id])
  if (!still) return
  let referrerGets = true
  if (s.monthlyCap > 0) {
    const [m] = await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM referrals WHERE referrer_id = $1 AND status = 'rewarded'
         AND date_trunc('month', (rewarded_at AT TIME ZONE 'UTC') + interval '2 hours') = ${LESOTHO_MONTH}`,
      [referral.referrer_id],
    )
    referrerGets = m.n < s.monthlyCap
  }
  const status: ReferralStatus = referrerGets ? 'rewarded' : 'capped'
  await q.query(
    'UPDATE referrals SET status = $2, rewarded_at = now(), referrer_reward = $3, friend_reward = $4 WHERE id = $1',
    [referral.id, status, referrerGets ? JSON.stringify(s.referrer) : null, JSON.stringify(s.friend)],
  )
  const { expiryMonths } = await getLoyaltySettings(q)
  const users = await getUsers(q, [referral.referrer_id, referral.friend_id])
  const referrer = users.get(referral.referrer_id)
  const friend = users.get(referral.friend_id)
  if (referrerGets) {
    await give(q, out, pay, referral.referrer_id, s.referrer, `${friend ? displayName(friend) : 'A friend'} joined`, `referral:${referral.friend_id}`, expiryMonths)
    if (s.referrer.amount > 0) {
      out?.notify({ userIds: [referral.referrer_id], category: 'money', title: 'Share & earn', body: `${friend ? displayName(friend) : 'Your friend'} joined EcoCash with your code. You got ${describe(s.referrer)}.`, data: { url: '/refer' } })
    }
  }
  await give(q, out, pay, referral.friend_id, s.friend, 'Welcome reward', 'referral_welcome', expiryMonths)
  if (s.friend.amount > 0) {
    out?.notify({ userIds: [referral.friend_id], category: 'money', title: 'Welcome reward', body: `You got ${describe(s.friend)} for joining${referrer ? ` with ${displayName(referrer)}’s code` : ''}.`, data: { url: '/refer' } })
  }
}

/** Makes `friend` the referral of `referrerId` (once per friend), and rewards at once when the trigger is joining. */
async function link(q: Queryable, out: Outbox | undefined, pay: Pay, referrerId: string, friend: UserRow, source: 'code' | 'invite', s: ReferralSettings): Promise<boolean> {
  const id = newId()
  const rows = await q.query<{ id: string }>(
    'INSERT INTO referrals (id, referrer_id, friend_id, source) VALUES ($1, $2, $3, $4) ON CONFLICT (friend_id) DO NOTHING RETURNING id',
    [id, referrerId, friend.id, source],
  )
  if (!rows.length) return false
  if (s.trigger === 'join') await reward(q, out, pay, { id, referrer_id: referrerId, friend_id: friend.id }, s)
  return true
}

async function isNewCustomer(q: Queryable, user: UserRow, claimDays: number): Promise<boolean> {
  const [r] = await q.query<{ ok: boolean }>(`SELECT created_at > now() - make_interval(days => $2::int) AS ok FROM users WHERE id = $1`, [user.id, claimDays])
  return Boolean(r?.ok)
}

/** On first sign-in, inside claimInvites' transaction: the first person who invited this number brought them. */
export async function referFromInvite(q: Queryable, out: Outbox, pay: Pay, inviterId: string, user: UserRow): Promise<void> {
  const s = await getReferralSettings(q)
  if (!s.enabled || !isCustomer(user) || !(await isNewCustomer(q, user, s.claimDays))) return
  const [inviter] = await q.query<{ role: string; kind: string }>('SELECT role, kind FROM users WHERE id = $1', [inviterId])
  if (!inviter || !isCustomer(inviter as UserRow)) return
  await link(q, out, pay, inviterId, user, 'invite', s)
}

/** A new customer enters a friend's code. */
export async function claimCode(ctx: Ctx, me: UserRow, rawCode: string): Promise<void> {
  const q0 = ctx.db
  const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  const s = await getReferralSettings(q0)
  if (!s.enabled) throw new AppError('FORBIDDEN', 'Share & earn isn’t available right now')
  if (!isCustomer(me)) throw new AppError('FORBIDDEN', 'Share & earn is for customers')
  const [owner] = await q0.query<{ user_id: string }>('SELECT user_id FROM referral_codes WHERE code = $1', [code])
  if (!owner) throw notFound('That code isn’t right. Check it with your friend.')
  if (owner.user_id === me.id) throw validation('That’s your own code. Share it with friends instead.')
  const [mine] = await q0.query('SELECT 1 FROM referrals WHERE friend_id = $1', [me.id])
  if (mine) throw conflict('You have already joined with a code')
  if (!(await isNewCustomer(q0, me, s.claimDays))) throw validation(`Codes can be used within ${s.claimDays} days of joining`)
  // No swapping codes: someone I brought can't bring me back.
  const [back] = await q0.query('SELECT 1 FROM referrals WHERE referrer_id = $1 AND friend_id = $2', [me.id, owner.user_id])
  if (back) throw validation('You brought this friend to EcoCash, so you can’t use their code')
  const [referrer] = await q0.query<UserRow>('SELECT * FROM users WHERE id = $1', [owner.user_id])
  if (!referrer || !isCustomer(referrer)) throw notFound('That code isn’t right. Check it with your friend.')
  await ctx.tx(async (q, out) => {
    if (!(await link(q, out, (input) => ctx.ledger.transfer(q, input), owner.user_id, me, 'code', s))) throw conflict('You have already joined with a code')
  })
}

/** Ledger hook (context.ts), inside every transfer's transaction: the friend's first qualifying payment. */
export async function referralForTransfer(q: Queryable, out: Outbox | undefined, pay: Pay, tx: TransactionRow): Promise<void> {
  if (!tx.from_user_id || !QUALIFYING.has(tx.kind)) return
  const [pending] = await q.query<{ id: string; referrer_id: string; friend_id: string }>(
    `SELECT id, referrer_id, friend_id FROM referrals WHERE friend_id = $1 AND status = 'pending'`,
    [tx.from_user_id],
  )
  if (!pending) return
  const s = await getReferralSettings(q)
  if (!s.enabled) return
  if (s.trigger === 'first_payment' && Number(tx.amount_cents) < Math.round(s.minPayment * 100)) return
  await reward(q, out, pay, pending, s)
}

// ---------- the customer's view ----------

export async function referralHome(q: Queryable, me: UserRow): Promise<ReferralHome> {
  const s = await getReferralSettings(q)
  const contact = await getContactSettings(q)
  const code = isCustomer(me) ? await codeFor(q, me.id) : ''
  const rows = await q.query<{ id: string; friend_id: string; status: ReferralStatus; source: 'code' | 'invite'; created_at: Date; rewarded_at: Date | null; referrer_reward: ReferralReward | null }>(
    'SELECT id, friend_id, status, source, created_at, rewarded_at, referrer_reward FROM referrals WHERE referrer_id = $1 ORDER BY created_at DESC LIMIT 50',
    [me.id],
  )
  const friends = await getUsers(q, rows.map((r) => r.friend_id))
  const earned = { points: 0, cash: 0 }
  for (const r of rows) {
    if (!r.referrer_reward) continue
    if (r.referrer_reward.kind === 'cash') earned.cash += Number(r.referrer_reward.amount)
    else earned.points += Number(r.referrer_reward.amount)
  }
  const [by] = await q.query<{ referrer_id: string }>('SELECT referrer_id FROM referrals WHERE friend_id = $1', [me.id])
  const byUser = by ? (await getUsers(q, [by.referrer_id])).get(by.referrer_id) : undefined
  const referrals: Referral[] = rows.map((r) => {
    const f = friends.get(r.friend_id)
    return { id: r.id, name: f ? displayName(f) : 'A friend', status: r.status, source: r.source, at: iso(r.created_at), rewardedAt: r.rewarded_at ? iso(r.rewarded_at) : null }
  })
  return {
    enabled: s.enabled && isCustomer(me),
    code,
    link: contact.shareLink,
    message: s.message,
    referrer: s.referrer,
    friend: s.friend,
    trigger: s.trigger,
    minPayment: s.minPayment,
    monthlyCap: s.monthlyCap,
    referrals,
    earned,
    canEnterCode: s.enabled && isCustomer(me) && !by && (await isNewCustomer(q, me, s.claimDays)),
    referredBy: byUser ? displayName(byUser) : null,
  }
}

// ---------- portal ----------

export async function referralSummary(q: Queryable): Promise<ReferralSummary> {
  const [t] = await q.query<{ total: number; pending: number; rewarded: number; last30d: number; points: number; cash: string }>(
    `SELECT count(*)::int AS total,
       count(*) FILTER (WHERE status = 'pending')::int AS pending,
       count(*) FILTER (WHERE status IN ('rewarded', 'capped'))::int AS rewarded,
       count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last30d,
       (COALESCE(sum((referrer_reward->>'amount')::numeric) FILTER (WHERE referrer_reward->>'kind' = 'points'), 0)
        + COALESCE(sum((friend_reward->>'amount')::numeric) FILTER (WHERE friend_reward->>'kind' = 'points'), 0))::int AS points,
       (COALESCE(sum((referrer_reward->>'amount')::numeric) FILTER (WHERE referrer_reward->>'kind' = 'cash'), 0)
        + COALESCE(sum((friend_reward->>'amount')::numeric) FILTER (WHERE friend_reward->>'kind' = 'cash'), 0))::text AS cash
     FROM referrals`,
  )
  const top = await q.query<{ referrer_id: string; rewarded: number; total: number }>(
    `SELECT referrer_id, count(*) FILTER (WHERE status = 'rewarded')::int AS rewarded, count(*)::int AS total
     FROM referrals GROUP BY referrer_id ORDER BY rewarded DESC, total DESC LIMIT 10`,
  )
  const users = await getUsers(q, top.map((r) => r.referrer_id))
  return {
    total: t.total,
    pending: t.pending,
    rewarded: t.rewarded,
    last30d: t.last30d,
    pointsGiven: t.points,
    cashGiven: fromCents(Math.round(Number(t.cash) * 100)),
    top: top.flatMap((r) => {
      const u = users.get(r.referrer_id)
      return u ? [{ user: toPublicUser(u), rewarded: r.rewarded, total: r.total }] : []
    }),
  }
}
