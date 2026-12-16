// The live EcoCash wallet behind the Ledger interface (gateways/ecocashOpenApi.ts). The 34 places that move money
// keep calling ctx.ledger.transfer; this maps each movement to an EcoCash Open API call:
//   person → person                SendMoney (the payer's PIN)
//   person → merchant or agent     PayMerchant / PayMerchantPinless / PayMerchantConsent (ECOCASH_MERCHANT_PAY)
//   agent → person (cash in)       CashIn (the agent's PIN)
//   merchant → person              MerchantToSubscriber (the merchant's PIN)
// Anything else (system wallets: fees, EcoSure, societies, ATM, banks, cards, remittance) isn't mapped yet and is
// refused with a clear message rather than half-done. Money calls are refused unless ECOCASH_ALLOW_MONEY=true.
//
// The PIN: EcoCash wants the customer's PIN on most money calls. checkPin (services/pins.ts) verifies it with EcoCash
// and holds it in memory for this server process for at most 60 seconds (the payment that follows); it is never
// stored, logged or sent anywhere but EcoCash.
import { AppError } from '../errors'
import type { Db, Queryable } from '../db/index'
import { newId, newReference } from '../lib/crypto'
import { EcoCashApiError, type EcoCashOpenApi, type EcoCashResult } from '../gateways/ecocashOpenApi'
import type { Ledger, TransactionRow, TransferInput, TransferResult } from './index'

// ---------- the PIN for the next payment ----------

const PIN_TTL_MS = 60_000
const held = new Map<string, { pin: string; until: number }>()

/** Called by checkPin after EcoCash accepted the PIN. */
export function holdPin(userId: string, pin: string) {
  held.set(userId, { pin, until: Date.now() + PIN_TTL_MS })
}
export function heldPin(userId: string): string | null {
  const h = held.get(userId)
  if (!h) return null
  if (h.until < Date.now()) {
    held.delete(userId)
    return null
  }
  return h.pin
}
export function forgetPins() {
  held.clear()
}

// ---------- the ledger ----------

export interface OpenApiLedgerOptions {
  allowMoney: boolean
  merchantPay: 'push' | 'pinless' | 'consent'
  /** How long to keep asking EcoCash about a payment still being processed before answering the customer. */
  pendingWaitMs: number
}

interface Party { id: string; msisdn: string | null; role: string; kind: string; code: string | null; name: string; business_name: string | null; status: string; balance_cents: number }

export class OpenApiLedger implements Ledger {
  constructor(private readonly api: EcoCashOpenApi, private readonly db: Db, private readonly opts: OpenApiLedgerOptions) {}

  async transfer(q: Queryable, input: TransferInput): Promise<TransferResult> {
    const { fromUserId, toUserId, amountCents } = input
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('amountCents must be a positive integer')
    if (fromUserId && fromUserId === toUserId) throw new AppError('VALIDATION', 'You cannot pay yourself')
    if (!this.opts.allowMoney) throw new AppError('FORBIDDEN', 'Payments through EcoCash are switched off on this server')

    const ids = [fromUserId, toUserId].filter((x): x is string => !!x).sort()
    const rows = await q.query<Party>('SELECT id, msisdn, role, kind, code, name, business_name, status, balance_cents FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids])
    const by = new Map(rows.map((r) => [r.id, r]))
    const from = fromUserId ? by.get(fromUserId) : null
    const to = toUserId ? by.get(toUserId) : null
    if ((fromUserId && !from) || (toUserId && !to)) throw new AppError('NOT_REGISTERED', 'Wallet not found')
    if (from && from.status !== 'active') throw new AppError('SUSPENDED', 'This wallet is suspended')
    if (to && to.status !== 'active') throw new AppError('CONFLICT', `${to.business_name || to.name}'s wallet is suspended`)

    const requestId = this.api.requestId()
    const call = this.plan(input, from ?? null, to ?? null, requestId)

    let r: EcoCashResult
    try {
      r = await call.run()
    } catch (err) {
      this.saveLater(requestId, call.op, input, 'failed', null, err instanceof Error ? err.message : String(err))
      if (err instanceof EcoCashApiError) throw new AppError('UNKNOWN', 'EcoCash isn’t answering right now. Nothing was paid. Try again in a moment')
      throw err
    }
    // Still being processed: ask again for a short while before answering.
    const until = Date.now() + this.opts.pendingWaitMs
    while (r.outcome === 'pending' && Date.now() < until) {
      await new Promise((res) => setTimeout(res, Math.min(2000, Math.max(0, until - Date.now()))))
      r = await this.api.status(requestId).catch(() => r)
    }
    if (r.outcome === 'pending') {
      // Kept for the callback or the minute check, which record the payment once EcoCash answers.
      this.saveLater(requestId, call.op, input, 'pending', r.txnId, r.message)
      throw new AppError('CONFLICT', 'EcoCash is still processing this payment. You’ll get a message when it’s done; don’t pay again')
    }
    if (r.outcome === 'failed') {
      this.saveLater(requestId, call.op, input, 'failed', r.txnId, r.message)
      throw refusal(r.message)
    }
    return this.record(q, input, requestId, call.op, r, from ?? null)
  }

  /** Which EcoCash call this movement is. */
  private plan(input: TransferInput, from: Party | null, to: Party | null, requestId: string): { op: string; run: () => Promise<EcoCashResult> } {
    const amount = input.amountCents
    const isBusiness = (p: Party) => p.role === 'merchant' || p.role === 'agent'
    const pinOf = (p: Party) => {
      const pin = heldPin(p.id)
      if (!pin) throw new AppError('VALIDATION', 'Confirm this payment with your EcoCash PIN (fingerprint and automatic payments aren’t connected to EcoCash yet)')
      return pin
    }
    if (from && to && from.kind === 'person' && to.kind === 'person' && from.msisdn && to.msisdn) {
      if (from.role === 'customer' && to.role === 'customer') {
        const pin = pinOf(from)
        return { op: 'SendMoney', run: () => this.api.sendMoney(from.msisdn!, to.msisdn!, pin, amount, requestId) }
      }
      if (from.role === 'customer' && isBusiness(to) && to.code) {
        return { op: `PayMerchant:${this.opts.merchantPay}`, run: () => this.api.payMerchant(this.opts.merchantPay, from.msisdn!, to.msisdn!, to.code!, amount, requestId) }
      }
      if (from.role === 'agent' && to.role === 'customer' && input.kind === 'cashin') {
        const pin = pinOf(from)
        return { op: 'CashIn', run: () => this.api.cashIn(to.msisdn!, from.msisdn!, pin, amount, requestId) }
      }
      if (isBusiness(from) && from.code && to.role === 'customer') {
        const pin = pinOf(from)
        return { op: 'MerchantToSubscriber', run: () => this.api.merchantToSubscriber(to.msisdn!, from.code!, pin, amount, requestId) }
      }
    }
    throw new AppError('CONFLICT', 'This kind of payment isn’t connected to EcoCash yet')
  }

  private static readonly INSERT = `INSERT INTO ecocash_payments (request_id, op, kind, from_user_id, to_user_id, amount_cents, label, note, message_id, batch_id, status, txn_id, message, transaction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`
  private values(requestId: string, op: string, input: TransferInput, status: string, txnId: string | null, message: string, transactionId: string | null) {
    return [requestId, op, input.kind, input.fromUserId, input.toUserId, input.amountCents, input.label ?? null, input.note ?? null, input.messageId ?? null, input.batchId ?? null, status, txnId, message.slice(0, 300) || null, transactionId]
  }
  /**
   * A payment that didn't go through (or is still pending) is written outside the payment's database transaction,
   * which is about to roll back; not awaited, so it waits for that transaction to end instead of for its locks.
   */
  private saveLater(requestId: string, op: string, input: TransferInput, status: 'pending' | 'failed', txnId: string | null, message: string) {
    void this.db.query(OpenApiLedger.INSERT, this.values(requestId, op, input, status, txnId, message, null)).catch(() => {})
  }

  /** The payment went through at EcoCash: record it here, with cached balances. */
  private async record(q: Queryable, input: TransferInput, requestId: string, op: string, r: EcoCashResult, from: Party | null): Promise<TransferResult> {
    const balances = new Map<string, number>()
    // EcoCash holds the real balances; ours are a cache shown in the app, corrected whenever EcoCash reports one.
    if (input.fromUserId) {
      let exact: number | null = null
      const pin = from ? heldPin(from.id) : null
      if (from?.msisdn && pin) exact = (await this.api.balance(from.msisdn, pin).catch(() => null))?.balanceCents ?? null
      const [b] = await q.query<{ balance_cents: number }>(
        'UPDATE users SET balance_cents = COALESCE($3, GREATEST(balance_cents - $2, 0)) WHERE id = $1 RETURNING balance_cents',
        [input.fromUserId, input.amountCents, exact],
      )
      balances.set(input.fromUserId, Number(b.balance_cents))
    }
    if (input.toUserId) {
      const [b] = await q.query<{ balance_cents: number }>('UPDATE users SET balance_cents = balance_cents + $2 WHERE id = $1 RETURNING balance_cents', [input.toUserId, input.amountCents])
      balances.set(input.toUserId, Number(b.balance_cents))
    }
    const tx = await insertTransaction(q, input, r.txnId)
    await q.query(OpenApiLedger.INSERT, this.values(requestId, op, input, 'success', r.txnId, r.message, tx.id))
    return { tx, balances }
  }
}

export async function insertTransaction(q: Queryable, input: Omit<TransferInput, 'batchId'> & { batchId?: string | null }, txnId: string | null): Promise<TransactionRow> {
  const [tx] = await q.query<TransactionRow>(
    `INSERT INTO transactions (id, reference, kind, amount_cents, from_user_id, to_user_id, label, note, message_id, batch_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [newId(), txnId || newReference(), input.kind, input.amountCents, input.fromUserId, input.toUserId, input.label ?? null, input.note ?? null, input.messageId ?? null, input.batchId ?? null],
  )
  return tx
}

/** EcoCash's refusal as an error people understand. */
export function refusal(message: string): AppError {
  if (/insufficient|not enough|low balance/i.test(message)) return new AppError('INSUFFICIENT_FUNDS', 'Not enough money in your EcoCash wallet')
  if (/\bpin\b/i.test(message)) return new AppError('WRONG_PIN', 'EcoCash didn’t accept the PIN')
  if (/limit/i.test(message)) return new AppError('LIMIT_EXCEEDED', `EcoCash refused this payment: ${message}`)
  return new AppError('VALIDATION', `EcoCash refused this payment${message ? `: ${message}` : ''}`)
}
