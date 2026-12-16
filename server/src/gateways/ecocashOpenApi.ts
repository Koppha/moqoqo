// EcoCash Open API (ETL), the live EcoCash wallet. Two services, both POST {base}/openapi/<Name> with JSON:
//   wallet   (ECOCASH_WALLET_URL,   Swagger http://10.1.11.53:8085/swagger/ui/index): BalanceEnquiry, SendMoney,
//            PayMerchant, PayMerchantPinless, MerchantToSubscriber, PayBill, QueryBill, SchoolFee, CashIn,
//            CashInLookUp, BankToWallet, ChangePin, PinReset, CustomerLookUp, UserRegistration, QueryTransactionStatus
//   services (ECOCASH_SERVICES_URL, Swagger http://10.1.11.53:8083/swagger/ui/index): Recharge, PurchaseBundle,
//            QueryNumberStatus, PayMerchantConsent, AddSociety, DeductFee, …
// Every call sends an Authorization header and, in the body, vendor_code, api_key, a request id and a checksum.
// Written from the Swagger definitions; NOT yet confirmed with ETL, so these are settings: the Authorization value,
// the checksum formula, the status values that mean success or "still processing", and how merchants are paid.
// The customer's PIN is sent where EcoCash asks for it and is never logged: every request is logged without it.

import { createHash, createHmac } from 'node:crypto'

export interface EcoCashOpenApiConfig {
  walletUrl: string
  servicesUrl: string | null
  vendorCode: string
  apiKey: string
  /** The whole Authorization header value, e.g. "Basic …" or "Bearer …". */
  authorization: string
  /** How the checksum is made: none, or a hash of `checksumTemplate` with {field} placeholders and {secret}. */
  checksum: { algorithm: 'none' | 'md5' | 'sha1' | 'sha256' | 'hmac-sha256'; template: string; secret: string; uppercase: boolean }
  /** txnstatus (or status) values that mean the payment went through, and that it is still being processed. */
  successStatuses: string[]
  pendingStatuses: string[]
  /** Public URL EcoCash calls back with results (our POST /v1/hooks/ecocash?token=…), or null. */
  callbackUrl: string | null
  timeoutMs: number
}

export type EcoCashOutcome = 'success' | 'pending' | 'failed'

export interface EcoCashResult {
  outcome: EcoCashOutcome
  /** EcoCash's transaction id, when it gave one. */
  txnId: string | null
  status: string
  message: string
  requestId: string
  raw: Record<string, unknown>
}

export class EcoCashApiError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly body: string) {
    super(message)
  }
}

/** Fields never written to logs. */
const SECRET_FIELDS = /^(pin|currentpin|newpin|confirmnewpin|password|cpassword|api_key|apikey|checksum|otp)$/i

export function redact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, SECRET_FIELDS.test(k) ? '•••' : v]))
}

/** "+26662227247" → "26662227247" (EcoCash's international form without +). */
export const ecocashMsisdn = (msisdn: string) => {
  const d = msisdn.replace(/\D/g, '')
  return d.length === 8 ? `266${d}` : d
}

export interface EcoCashLogEntry { op: string; requestId: string; request: Record<string, unknown>; httpStatus: number | null; response: unknown; ms: number }

export class EcoCashOpenApi {
  private seq = 0
  constructor(
    private readonly cfg: EcoCashOpenApiConfig,
    private readonly fetchFn: typeof fetch = fetch,
    /** Every call, without secrets (the server writes these to ecocash_requests). */
    private readonly onLog: (e: EcoCashLogEntry) => void = () => {},
  ) {}

  /** A request id: EcoCash Super App prefix + time + counter, unique per call. */
  requestId(): string {
    this.seq = (this.seq + 1) % 1000
    return `ESA${Date.now()}${String(this.seq).padStart(3, '0')}`
  }

  checksum(fields: Record<string, unknown>): string {
    const c = this.cfg.checksum
    if (c.algorithm === 'none' || !c.template) return ''
    const text = c.template.replace(/\{(\w+)\}/g, (_, k: string) => (k === 'secret' ? c.secret : String(fields[k] ?? '')))
    const hex = c.algorithm === 'hmac-sha256' ? createHmac('sha256', c.secret).update(text).digest('hex') : createHash(c.algorithm).update(text).digest('hex')
    return c.uppercase ? hex.toUpperCase() : hex
  }

  outcome(status: string, message: string): EcoCashOutcome {
    const s = status.trim().toUpperCase()
    if (this.cfg.successStatuses.some((x) => x.toUpperCase() === s)) return 'success'
    if (this.cfg.pendingStatuses.some((x) => x.toUpperCase() === s)) return 'pending'
    // No status: judge by the message EcoCash sent.
    if (!s && /success/i.test(message) && !/unsuccess|not success/i.test(message)) return 'success'
    return 'failed'
  }

  private async post(service: 'wallet' | 'services', op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const base = service === 'wallet' ? this.cfg.walletUrl : this.cfg.servicesUrl
    if (!base) throw new EcoCashApiError(`EcoCash ${service} API isn't configured`, 0, '')
    const started = Date.now()
    const requestId = String(body.requestId ?? body.requestid ?? body.transactionId ?? body.transactionid ?? '')
    let httpStatus: number | null = null
    let parsed: unknown = null
    try {
      const res = await this.fetchFn(`${base.replace(/\/+$/, '')}/openapi/${op}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', Authorization: this.cfg.authorization },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      })
      httpStatus = res.status
      const text = await res.text()
      try {
        parsed = text ? JSON.parse(text) : {}
      } catch {
        parsed = { message: text.slice(0, 300) }
      }
      if (!res.ok) throw new EcoCashApiError(`EcoCash ${op}: HTTP ${res.status}`, res.status, text.slice(0, 300))
      return (parsed ?? {}) as Record<string, unknown>
    } finally {
      this.onLog({ op, requestId, request: redact(body), httpStatus, response: parsed, ms: Date.now() - started })
    }
  }

  private result(raw: Record<string, unknown>, requestId: string): EcoCashResult {
    const get = (...keys: string[]) => {
      for (const k of keys) for (const [rk, v] of Object.entries(raw)) if (rk.toLowerCase() === k && v !== null && v !== undefined) return String(v)
      return ''
    }
    const status = get('txnstatus', 'status', 'statuscode', 'responsecode', 'rechargestatus', 'status_code')
    const message = get('message', 'narrative', 'responsedesc', 'status_description', 'errordescription')
    return { outcome: this.outcome(status, message), txnId: get('txnid', 'transactionid') || null, status, message, requestId, raw }
  }

  private common(requestId: string, fields: Record<string, unknown>) {
    const body: Record<string, unknown> = { ...fields, requestId, vendor_code: this.cfg.vendorCode, api_key: this.cfg.apiKey }
    if (this.cfg.callbackUrl) body.callbackurl = this.cfg.callbackUrl
    body.checksum = this.checksum(body)
    return body
  }

  // ---------- reads ----------

  /** Balance; needs the customer's PIN. A wrong PIN comes back as a failed result. */
  async balance(msisdn: string, pin: string): Promise<EcoCashResult & { balanceCents: number | null }> {
    const requestId = this.requestId()
    const raw = await this.post('wallet', 'BalanceEnquiry', this.common(requestId, { Msisdn: ecocashMsisdn(msisdn), Pin: pin }))
    const r = this.result(raw, requestId)
    const bal = Number(String(raw.balance ?? '').replace(/,/g, ''))
    return { ...r, balanceCents: Number.isFinite(bal) && String(raw.balance ?? '') !== '' ? Math.round(bal * 100) : null }
  }

  /** The wallet's owner as EcoCash knows them (name, ID, date of birth, status). */
  async customer(msisdn: string): Promise<Record<string, string>> {
    const requestId = this.requestId()
    const raw = await this.post('wallet', 'CustomerLookUp', this.common(requestId, { Msisdn: ecocashMsisdn(msisdn) }))
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)]))
  }

  async status(transactionId: string): Promise<EcoCashResult> {
    const body: Record<string, unknown> = { transactionId, vendor_code: this.cfg.vendorCode, api_key: this.cfg.apiKey }
    body.checksum = this.checksum(body)
    return this.result(await this.post('wallet', 'QueryTransactionStatus', body), transactionId)
  }

  // ---------- money ----------

  async sendMoney(from: string, to: string, pin: string, amountCents: number, requestId = this.requestId()): Promise<EcoCashResult> {
    const raw = await this.post('wallet', 'SendMoney', this.common(requestId, { msisdn: ecocashMsisdn(from), receiver_msisdn: ecocashMsisdn(to), Pin: pin, amount: (amountCents / 100).toFixed(2) }))
    return this.result(raw, requestId)
  }

  /** mode push: EcoCash asks the customer for the PIN on their phone; pinless: no PIN (already confirmed in the app); consent: a pre-approved payment. */
  async payMerchant(mode: 'push' | 'pinless' | 'consent', payer: string, merchantNumber: string, merchantCode: string, amountCents: number, requestId = this.requestId()): Promise<EcoCashResult> {
    const op = mode === 'pinless' ? 'PayMerchantPinless' : mode === 'consent' ? 'PayMerchantConsent' : 'PayMerchant'
    const service = mode === 'consent' ? 'services' : 'wallet'
    const raw = await this.post(service, op, this.common(requestId, { msisdn: ecocashMsisdn(payer), merchantNumber: ecocashMsisdn(merchantNumber), merchCode: merchantCode, amount: (amountCents / 100).toFixed(2) }))
    return this.result(raw, requestId)
  }

  /** A merchant pays a customer (refunds, payouts), with the merchant's PIN. */
  async merchantToSubscriber(customer: string, merchantCode: string, merchantPin: string, amountCents: number, requestId = this.requestId()): Promise<EcoCashResult> {
    const raw = await this.post('wallet', 'MerchantToSubscriber', this.common(requestId, { msisdn: ecocashMsisdn(customer), merchCode: merchantCode, amount: (amountCents / 100).toFixed(2), pin: merchantPin }))
    return this.result(raw, requestId)
  }

  /** An agent puts cash into a customer's wallet, with the agent's PIN. */
  async cashIn(customer: string, agentNumber: string, agentPin: string, amountCents: number, requestId = this.requestId()): Promise<EcoCashResult> {
    const body: Record<string, unknown> = { targetMsisdn: ecocashMsisdn(customer), amount: (amountCents / 100).toFixed(2), agentNumber: ecocashMsisdn(agentNumber), pin: agentPin, requestid: requestId, vendor_code: this.cfg.vendorCode }
    return this.result(await this.post('wallet', 'CashIn', body), requestId)
  }

  async payBill(payer: string, pin: string, biller: string, account: string, amountCents: number, extra: { customerName?: string; productType?: string } = {}, requestId = this.requestId()): Promise<EcoCashResult> {
    const raw = await this.post('wallet', 'PayBill', this.common(requestId, {
      msisdn: ecocashMsisdn(payer), pin, billername: biller, account, amount: (amountCents / 100).toFixed(2), msisdn2: '', custName: extra.customerName ?? '', producttype: extra.productType ?? '',
    }))
    return this.result(raw, requestId)
  }
}
