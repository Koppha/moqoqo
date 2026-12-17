import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Config } from '../src/config'
import { forgetPins } from '../src/ecocash/openApiLedger'
import { configureEcoCashPins } from '../src/services/pins'
import { EcoCashOpenApi, redact } from '../src/gateways/ecocashOpenApi'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// The live EcoCash wallet (EcoCash Open API) behind the ledger, against a stand-in EcoCash: PINs are checked with
// EcoCash and passed on for the payment, never logged; nothing moves unless money is switched on; results that
// arrive later are settled by callback or status check.

const LIVE: NonNullable<Config['ecocash']> = {
  walletUrl: 'http://ecocash.test:8085', servicesUrl: 'http://ecocash.test:8083', vendorCode: 'ESA', apiKey: 'key-123',
  authorization: 'Basic dGVzdA==', checksum: { algorithm: 'md5', template: '{msisdn}{amount}{requestId}{secret}', secret: 's3cret', uppercase: false },
  successStatuses: ['200', 'SUCCESS'], pendingStatuses: ['PENDING'], callbackUrl: 'https://app.test/v1/hooks/ecocash?token=hook', timeoutMs: 2000,
  allowMoney: true, merchantPay: 'push', pendingWaitMs: 0, verifyPins: true, callbackSecret: 'hook',
}

/** A stand-in EcoCash: the real PIN for every number is 1969; answers per operation can be changed. */
class FakeEcoCash {
  calls: { op: string; body: any; auth: string }[] = []
  balances = new Map<string, number>([['26662000021', 500], ['26662555010', 80]])
  nextStatus: string | null = null
  statusAnswer = 'SUCCESS'
  fetch = (async (url: string, init: any) => {
    const op = url.split('/openapi/')[1]
    const body = JSON.parse(init.body)
    this.calls.push({ op, body, auth: init.headers.Authorization })
    const pinOk = (body.Pin ?? body.pin) === '1969'
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 })
    switch (op) {
      case 'BalanceEnquiry':
        return pinOk ? json({ txnstatus: '200', balance: String(this.balances.get(body.Msisdn) ?? 0), message: 'Balance enquiry successful' }) : json({ txnstatus: '400', message: 'Invalid PIN' })
      case 'SendMoney': {
        if (!pinOk) return json({ txnstatus: '400', message: 'Invalid PIN' })
        const st = this.nextStatus ?? '200'
        this.nextStatus = null
        if (st === '200') this.balances.set(body.msisdn, (this.balances.get(body.msisdn) ?? 0) - Number(body.amount))
        return json({ txnstatus: st, txnid: `EC${this.calls.length}`, message: st === '200' ? 'Transaction successful' : st === 'PENDING' ? 'Processing' : 'Insufficient funds' })
      }
      case 'QueryTransactionStatus':
        return json({ txnstatus: this.statusAnswer, txnid: 'EC-LATE', message: 'Done' })
      default:
        return json({ txnstatus: '200', txnid: `EC${this.calls.length}`, message: 'Transaction successful' })
    }
  }) as unknown as typeof fetch
}

let t: TestServer
let fake: FakeEcoCash
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }
let chatId: string
const send = (amount: number, pin = '1969') =>
  t.call('POST', '/v1/payments/send', { chatId, toUserId: thabo.user.id, amount, pin, kind: 'money', clientId: crypto.randomUUID() }, lerato.token)

beforeAll(async () => {
  fake = new FakeEcoCash()
  t = await startTestServer({ ecocashFetch: fake.fetch }, { ecocash: LIVE })
  // Signing in checks the PIN with EcoCash too: the real one is 1969.
  lerato = await t.login(N.lerato, 'customer', '1969')
  thabo = await t.login(N.thabo, 'customer', '1969')
  chatId = (await t.call('POST', '/v1/chats', { msisdn: N.thabo }, lerato.token)).body.id
})
afterAll(async () => {
  await t.close()
  configureEcoCashPins(null)
  forgetPins()
})

describe('EcoCash Open API client', () => {
  it('sends the authorization, vendor code, API key and checksum; logs never hold the PIN', async () => {
    const api = new EcoCashOpenApi(LIVE, fake.fetch)
    await api.sendMoney('+26662000021', '62555010', '1969', 1250, 'REQ1')
    const call = fake.calls.at(-1)!
    expect(call.auth).toBe('Basic dGVzdA==')
    expect(call.body).toMatchObject({ msisdn: '26662000021', receiver_msisdn: '26662555010', amount: '12.50', requestId: 'REQ1', vendor_code: 'ESA', api_key: 'key-123', callbackurl: LIVE.callbackUrl })
    expect(call.body.checksum).toBe(crypto.createHash('md5').update('2666200002112.50REQ1s3cret').digest('hex'))
    expect(redact(call.body)).toMatchObject({ Pin: '•••', api_key: '•••', checksum: '•••', msisdn: '26662000021' })
    expect(api.outcome('PENDING', '')).toBe('pending')
    expect(api.outcome('', 'Transaction successful')).toBe('success')
    expect(api.outcome('', 'Transaction unsuccessful')).toBe('failed')
  })
})

describe('the live wallet behind the ledger', () => {
  it('checks the PIN with EcoCash, sends the money and records it, with EcoCash’s balance', async () => {
    const r = await send(100)
    expect(r.status).toBe(200)
    const sent = fake.calls.filter((c) => c.op === 'SendMoney').at(-1)!
    expect(sent.body).toMatchObject({ msisdn: '26662000021', receiver_msisdn: '26662555010', Pin: '1969', amount: '100.00' })
    expect(await balanceOf(t, lerato.token)).toBe(387.5) // EcoCash's own balance (M500 − M12.50 − M100), not a local sum
    const [p] = await t.server.db.query<any>(`SELECT op, status, txn_id FROM ecocash_payments WHERE op = 'SendMoney'`)
    expect(p).toMatchObject({ op: 'SendMoney', status: 'success' })
    // Nothing secret in the call log.
    const logs = await t.server.db.query<{ request: any }>('SELECT request FROM ecocash_calls')
    expect(JSON.stringify(logs)).not.toContain('1969')
    expect(JSON.stringify(logs)).not.toContain('key-123')
  })

  it('a wrong PIN is refused by EcoCash before any payment', async () => {
    const before = fake.calls.filter((c) => c.op === 'SendMoney').length
    expect((await send(5, '1234')).body.error.code).toBe('WRONG_PIN')
    expect(fake.calls.filter((c) => c.op === 'SendMoney').length).toBe(before)
  })

  it('EcoCash’s refusal reaches the customer, and a late answer is settled by the callback', async () => {
    fake.nextStatus = 'FAILED'
    expect((await send(9999)).body.error.code).toBe('INSUFFICIENT_FUNDS')

    fake.nextStatus = 'PENDING'
    const r = await send(20)
    expect(r.body.error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('still processing') })
    const [p] = await t.server.db.query<{ request_id: string }>(`SELECT request_id FROM ecocash_payments WHERE status = 'pending'`)
    expect((await t.call('POST', '/v1/hooks/ecocash?token=wrong', { requestId: p.request_id, txnstatus: '200' })).status).toBe(403)
    const hook = await t.call('POST', '/v1/hooks/ecocash?token=hook', { requestId: p.request_id, txnstatus: '200', txnid: 'EC-CB', message: 'Done' })
    expect(hook.body).toEqual({ ok: true, settled: 'success' })
    const [done] = await t.server.db.query<any>('SELECT status, transaction_id FROM ecocash_payments WHERE request_id = $1', [p.request_id])
    expect(done.status).toBe('success')
    expect(done.transaction_id).toBeTruthy()
    // A replay doesn't record it twice.
    expect((await t.call('POST', '/v1/hooks/ecocash?token=hook', { requestId: p.request_id, txnstatus: '200' })).body.settled).toBe('success')
    expect((await t.server.db.query('SELECT 1 FROM transactions WHERE reference = $1', ['EC-CB'])).length).toBe(1)
  })

  it('the minute check settles payments EcoCash answered later', async () => {
    fake.nextStatus = 'PENDING'
    await send(15)
    await t.server.db.query(`UPDATE ecocash_payments SET created_at = now() - interval '1 minute' WHERE status = 'pending'`)
    fake.statusAnswer = 'SUCCESS'
    await t.server.ecocashReconciler.run()
    expect((await t.server.db.query(`SELECT 1 FROM ecocash_payments WHERE status = 'pending'`)).length).toBe(0)
  })

  it('kinds not mapped to EcoCash yet are refused, not half done', async () => {
    const [ecosure] = await t.server.db.query<{ id: string }>(`SELECT id FROM users WHERE biller = 'ecosure'`)
    const err = await t.server.ctx.tx((q) => t.server.ctx.ledger.transfer(q, { kind: 'ecosure', fromUserId: lerato.user.id, toUserId: ecosure.id, amountCents: 100 })).catch((e) => e)
    expect(err.message).toMatch(/isn’t connected to EcoCash yet/)
  })
})

describe('the live wallet with money switched off', () => {
  it('checks PINs and balances but refuses to move money', async () => {
    const off = new FakeEcoCash()
    const ro = await startTestServer({ ecocashFetch: off.fetch }, { ecocash: { ...LIVE, allowMoney: false } })
    try {
      const me = await ro.login(N.lerato, 'customer', '1969')
      const them = await ro.login(N.thabo, 'customer', '1969')
      const chat = (await ro.call('POST', '/v1/chats', { msisdn: N.thabo }, me.token)).body.id
      const r = await ro.call('POST', '/v1/payments/send', { chatId: chat, toUserId: them.user.id, amount: 5, pin: '1969', kind: 'money', clientId: crypto.randomUUID() }, me.token)
      expect(r.body.error).toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('switched off') })
      expect(off.calls.some((c) => c.op === 'SendMoney')).toBe(false)
      expect(off.calls.some((c) => c.op === 'BalanceEnquiry')).toBe(true)
    } finally {
      await ro.close()
    }
  })
})

describe('the ETL OpenApi gateway (one address, /Token sign-in)', () => {
  const GATEWAY: NonNullable<Config['ecocash']> = {
    ...LIVE, walletUrl: 'http://gw.test:8086', servicesUrl: 'http://gw.test:8086', layout: 'gateway', authorization: '',
    token: { username: 'esa', password: 'pw-secret', grantType: 'password' },
  }
  const make = () => {
    const calls: { url: string; auth?: string; body: any }[] = []
    let issued = 0
    let reject = false
    const fetchFn = (async (url: string, init: any) => {
      if (url.endsWith('/Token')) {
        const form = init.body as FormData
        issued++
        calls.push({ url, body: Object.fromEntries(form.entries()) })
        return new Response(JSON.stringify({ access_token: `tok${issued}`, token_type: 'bearer', expires_in: 3600 }), { status: 200 })
      }
      const auth = init.headers.Authorization
      calls.push({ url, auth, body: JSON.parse(init.body) })
      if (reject) { reject = false; return new Response('', { status: 401 }) }
      return new Response(JSON.stringify({ txnstatus: '200', txnid: 'GW1', balance: '12.50', message: 'ok' }), { status: 200 })
    }) as unknown as typeof fetch
    const logs: any[] = []
    const api = new EcoCashOpenApi(GATEWAY, fetchFn, (l) => logs.push(l))
    return { api, calls, logs, rejectNext: () => { reject = true }, issued: () => issued }
  }

  it('signs in once, sends the Bearer token and puts each operation where the gateway has it', async () => {
    const g = make()
    await g.api.balance('+26662000021', '1969')
    await g.api.cashIn('+26662000021', '+26662555010', '1969', 1000)
    await g.api.cashOut('+26662000021', 'AG-0001', '1969', 500)
    await g.api.schoolFee('+26662000021', '1969', '2001', 'ST-1', 'B-1', 25000)
    await g.api.recharge('+26662000021', 10)
    await g.api.numberStatus('+26662000021')
    const urls = g.calls.map((c) => c.url)
    expect(urls).toEqual([
      'http://gw.test:8086/Token',
      'http://gw.test:8086/openapi/BalanceEnquiry',
      'http://gw.test:8086/openapi/Cashin',
      'http://gw.test:8086/openapi/Cashout',
      'http://gw.test:8086/api/SchoolFee',
      'http://gw.test:8086/pas/Recharge',
      'http://gw.test:8086/pas/QueryNumberStatus',
    ])
    expect(g.issued()).toBe(1)
    expect(g.calls[0].body).toEqual({ grant_type: 'password', username: 'esa', password: 'pw-secret' })
    expect(g.calls.slice(1).every((c) => c.auth === 'Bearer tok1')).toBe(true)
    expect(g.calls[1].body).toMatchObject({ msisdn: '26662000021', pin: '1969' })
    expect(g.calls[5].body).toMatchObject({ number: 26662000021, amount: 10 })
    // Neither the password, the token nor a PIN is ever logged.
    const logged = JSON.stringify(g.logs)
    expect(logged).not.toContain('pw-secret')
    expect(logged).not.toContain('tok1')
    expect(logged).not.toContain('1969')
  })

  it('signs in again once when the gateway says 401', async () => {
    const g = make()
    await g.api.balance('+26662000021', '1969')
    g.rejectNext()
    const r = await g.api.balance('+26662000021', '1969')
    expect(r.balanceCents).toBe(1250)
    expect(g.issued()).toBe(2)
    expect(g.calls.at(-1)!.auth).toBe('Bearer tok2')
  })
})