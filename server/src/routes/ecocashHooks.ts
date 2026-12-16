// EcoCash calls back here with the result of a payment it was still processing (the callbackurl we send it).
// The shared secret travels as ?token=…; a call without it is refused. The result is applied only to a payment we
// sent and that is still pending, so a replayed or forged callback can't create money.
import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Ctx } from '../context'
import { settlePayment } from '../ecocash/settle'
import { forbidden } from '../errors'
import type { EcoCashOpenApi } from '../gateways/ecocashOpenApi'

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export async function ecocashHookRoutes(app: FastifyInstance, ctx: Ctx, api: EcoCashOpenApi | null) {
  app.post('/v1/hooks/ecocash', async (req) => {
    const secret = ctx.config.ecocash?.callbackSecret
    const token = String((req.query as Record<string, unknown>)?.token ?? '')
    if (!api || !secret || !same(token, secret)) throw forbidden('Not allowed')
    const body = (req.body ?? {}) as Record<string, unknown>
    const get = (...keys: string[]) => {
      for (const k of keys) for (const [bk, v] of Object.entries(body)) if (bk.toLowerCase() === k && v !== null && v !== undefined && v !== '') return String(v)
      return ''
    }
    const requestId = get('requestid', 'exttransactionid', 'transactionid', 'trid')
    if (!requestId) return { ok: false }
    const status = get('txnstatus', 'status')
    const message = get('message')
    // Trust the status only by asking EcoCash ourselves when the callback is unclear.
    const outcome = api.outcome(status, message)
    const result = outcome === 'pending' ? await api.status(requestId).catch(() => null) : { outcome, txnId: get('txnid') || null, message }
    const settled = result ? await settlePayment(ctx, requestId, result) : 'pending'
    return { ok: true, settled }
  })
}
