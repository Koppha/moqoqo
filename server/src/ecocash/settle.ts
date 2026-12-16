// Payments EcoCash was still processing when the customer was answered: finished here when EcoCash calls back
// (POST /v1/hooks/ecocash) or when the minute check asks EcoCash (QueryTransactionStatus). Only then is the payment
// recorded in transactions, and the payer told in their EcoCash chat by notification.
import type { Ctx } from '../context'
import type { EcoCashOpenApi, EcoCashResult } from '../gateways/ecocashOpenApi'
import { formatM } from '../lib/money'
import { insertTransaction } from './openApiLedger'

interface PendingRow {
  request_id: string; kind: string; from_user_id: string | null; to_user_id: string | null; amount_cents: number
  label: string | null; note: string | null; message_id: string | null; batch_id: string | null; status: string
}

/** Applies EcoCash's final answer to a pending payment (no-op if it's already settled). */
export async function settlePayment(ctx: Ctx, requestId: string, r: Pick<EcoCashResult, 'outcome' | 'txnId' | 'message'>): Promise<'success' | 'failed' | 'pending' | 'unknown'> {
  if (r.outcome === 'pending') return 'pending'
  return ctx.tx(async (q, out) => {
    const [p] = await q.query<PendingRow>('SELECT * FROM ecocash_payments WHERE request_id = $1 FOR UPDATE', [requestId])
    if (!p) return 'unknown'
    if (p.status !== 'pending') return p.status as 'success' | 'failed'
    const amount = formatM(Number(p.amount_cents))
    if (r.outcome === 'failed') {
      await q.query(`UPDATE ecocash_payments SET status = 'failed', txn_id = COALESCE($2, txn_id), message = $3, updated_at = now() WHERE request_id = $1`, [requestId, r.txnId, r.message || null])
      if (p.from_user_id) out.notify({ userIds: [p.from_user_id], category: 'money', title: 'Payment not made', body: `Your payment of ${amount}${p.label ? ` (${p.label})` : ''} didn’t go through at EcoCash. No money was taken.` })
      return 'failed'
    }
    const amountCents = Number(p.amount_cents)
    if (p.from_user_id) {
      const [b] = await q.query<{ balance_cents: number }>('UPDATE users SET balance_cents = GREATEST(balance_cents - $2, 0) WHERE id = $1 RETURNING balance_cents', [p.from_user_id, amountCents])
      out.balance(p.from_user_id, Number(b.balance_cents))
    }
    if (p.to_user_id) {
      const [b] = await q.query<{ balance_cents: number }>('UPDATE users SET balance_cents = balance_cents + $2 WHERE id = $1 RETURNING balance_cents', [p.to_user_id, amountCents])
      out.balance(p.to_user_id, Number(b.balance_cents))
    }
    const tx = await insertTransaction(q, {
      kind: p.kind as never, fromUserId: p.from_user_id, toUserId: p.to_user_id, amountCents, label: p.label, note: p.note, messageId: p.message_id, batchId: p.batch_id,
    }, r.txnId)
    await q.query(`UPDATE ecocash_payments SET status = 'success', txn_id = COALESCE($2, txn_id), message = $3, transaction_id = $4, updated_at = now() WHERE request_id = $1`, [requestId, r.txnId, r.message || null, tx.id])
    if (p.from_user_id) out.notify({ userIds: [p.from_user_id], category: 'money', title: 'Payment made', body: `Your payment of ${amount}${p.label ? ` (${p.label})` : ''} went through. Reference ${tx.reference}.` })
    return 'success'
  })
}

/** Every minute: asks EcoCash about payments still pending (older than 20 s); drops call logs older than 90 days. */
export function createEcoCashReconciler(ctx: Ctx, api: EcoCashOpenApi | null, everyMs = 60_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = async () => {
    if (!api) return
    const pending = await ctx.db.query<{ request_id: string }>(
      `SELECT request_id FROM ecocash_payments WHERE status = 'pending' AND created_at < now() - interval '20 seconds' AND created_at > now() - interval '48 hours' ORDER BY created_at LIMIT 50`,
    )
    for (const { request_id } of pending) {
      try {
        await settlePayment(ctx, request_id, await api.status(request_id))
      } catch (err) {
        ctx.log.warn({ err: (err as Error).message, request_id }, 'EcoCash status check failed')
      }
    }
    await ctx.db.query(`DELETE FROM ecocash_calls WHERE at < now() - interval '90 days'`)
  }
  return {
    run,
    start() {
      if (timer || !api) return
      timer = setInterval(() => void run().catch((err) => ctx.log.warn({ err: (err as Error).message }, 'EcoCash reconcile failed')), everyMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
