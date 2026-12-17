// EcoCash Open API (ETL), the live EcoCash wallet. Two services, both POST {base}/openapi/<Name> with JSON:
//   wallet   (ECOCASH_WALLET_URL,   Swagger http://10.1.11.53:8085/swagger/ui/index): BalanceEnquiry, SendMoney,
//            PayMerchant, PayMerchantPinless, MerchantToSubscriber, PayBill, QueryBill, SchoolFee, CashIn,
//            CashInLookUp, BankToWallet, ChangePin, PinReset, CustomerLookUp, UserRegistration, QueryTransactionStatus
//   services (ECOCASH_SERVICES_URL, Swagger http://10.1.11.53:8083/swagger/ui/index): Recharge, PurchaseBundle,
//            QueryNumberStatus, PayMerchantConsent, AddSociety, DeductFee, …
// Gateway layout (ECOCASH_GATEWAY_URL, Swagger http://10.1.10.6:8086/swagger/index.html, "ETL OpenApi API v1"): one
// address for everything: POST {base}/openapi/<Op> for the wallet, {base}/pas/<Op> for Recharge, PurchaseBundle and
// QueryNumberStatus, {base}/api/SchoolFee; a Bearer token from POST {base}/Token (form: grant_type, username,
// password), kept until it expires and fetched again on a 401.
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
  /** The whole Authorization header value, e.g. "Basic …" or "Bearer …" (unused when `token` is set). */
  authorization: string
  /** split: wallet and services on their own addresses (8085/8083); gateway: one address with /openapi, /pas and /api. */
  layout?: 'split' | 'gateway'
  /** Sign in with POST {walletUrl}/Token for a Bearer token (gateway). */
  token?: { username: string; password: string; grantType: string } | null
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
const SECRET_FIELDS = /^(pin|currentpin|newpin|confirmnewpin|password|cpassword|api_key|apikey|checksum|otp|access_token|token)$/i

/** Gateway layout: where each operation lives, and its exact name there (from the 8086 Swagger). */
const GATEWAY_PREFIX: Record<string, string> = { Recharge: 'pas', PurchaseBundle: 'pas', QueryNumberStatus: 'pas', SchoolFee: 'api' }
const GATEWAY_NAME: Record<string, string> = { CashIn: 'Cashin', CashOut: 'Cashout', PayMerchant: 'Paymerchant' }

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
  private bearer: { value: string; until: number } | null = null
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

  /** The Authorization header: a Bearer token from /Token (kept until a minute before it expires), or the fixed value. */
  private async authHeader(fresh = false): Promise<string> {
    const tok = this.cfg.token
    if (!tok) return this.cfg.authorization
    if (!fresh && this.bearer && this.bearer.until > Date.now()) return this.bearer.value
    const form = new FormData()
    form.set('grant_type', tok.grantType)
    form.set('username', tok.username)
    form.set('password', tok.password)
    const started = Date.now()
    let httpStatus: number | null = null
    let parsed: Record<string, unknown> = {}
    try {
      const res = await this.fetchFn(`${this.cfg.walletUrl.replace(/\/+$/, '')}/Token`, { method: 'POST', body: form, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.cfg.timeoutMs) })
      httpStatus = res.status
      const text = await res.text()
      try { parsed = text ? JSON.parse(text) : {} } catch { parsed = { message: text.slice(0, 300) } }
      if (!res.ok) throw new EcoCashApiError(`EcoCash sign-in: HTTP ${res.status}`, res.status, text.slice(0, 300))
      const value = String(parsed.access_token ?? parsed.token ?? parsed.accessToken ?? '')
      if (!value) throw new EcoCashApiError('EcoCash sign-in gave no token', res.status, '')
      const type = String(parsed.token_type ?? 'Bearer')
      const seconds = Number(parsed.expires_in ?? parsed.expiresIn ?? 3600)
      this.bearer = { value: `${type.toLowerCase() === 'bearer' ? 'Bearer' : type} ${value}`, until: Date.now() + Math.max(60, (Number.isFinite(seconds) ? seconds : 3600) - 60) * 1000 }
      return this.bearer.value
    } finally {
      // The username is fine to keep; the password and the token never are.
      this.onLog({ op: 'Token', requestId: '', request: { grant_type: tok.grantType, username: tok.username, password: '•••' }, httpStatus, response: redact(parsed), ms: Date.now() - started })
    }
  }

  private url(service: 'wallet' | 'services', op: string): string {
    const gateway = this.cfg.layout === 'gateway'
    const base = gateway ? this.cfg.walletUrl : service === 'wallet' ? this.cfg.walletUrl : this.cfg.servicesUrl
    if (!base) throw new EcoCashApiError(`EcoCash ${service} API isn't configured`, 0, '')
    const root = base.replace(/\/+$/, '')
    return gateway ? `${root}/${GATEWAY_PREFIX[op] ?? 'openapi'}/${GATEWAY_NAME[op] ?? op}` : `${root}/openapi/${op}`
  }

  private async post(service: 'wallet' | 'services', op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = this.url(service, op)
    const started = Date.now()
    const requestId = String(body.requestId ?? body.requestid ?? body.transactionId ?? body.transactionid ?? '')
    let httpStatus: number | null = null
    let parsed: unknown = null
    try {
      const send = async (fresh: boolean) => this.fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', Authorization: await this.authHeader(fresh) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      })
      let res = await send(false)
      // The token ran out early (or the gateway restarted): sign in again once.
      if (res.status === 401 && this.cfg.token) res = await send(true)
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
    const raw = await this.post('wallet', 'BalanceEnquiry', this.common(requestId, this.cfg.layout === 'gateway' ? { msisdn: ecocashMsisdn(msisdn), pin } : { Msisdn: ecocashMsisdn(msisdn), Pin: pin }))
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
    const raw = await this.post('wallet', 'SendMoney', this.common(requestId, { msisdn: ecocashMsisdn(from), receiver_msisdn: ecocashMsisdn(to), [this.cfg.layout === 'gateway' ? 'pin' : 'Pin']: pin, amount: (amountCents / 100).toFixed(2) }))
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

  /** A customer takes cash from an agent (the customer's PIN), by the agent's code. */
  async cashOut(customer: string, agentCode: string, pin: string, amountCents: number, transactionId = this.requestId()): Promise<EcoCashResult> {
    const body = { msisdn: ecocashMsisdn(customer), agentcode: agentCode, pin, amount: (amountCents / 100).toFixed(2), transactionid: transactionId }
    return this.result(await this.post('wallet', 'CashOut', body), transactionId)
  }

  /** School fees to a school's merchant code, with the school's reference (and the bill/account number). */
  async schoolFee(payer: string, pin: string, merchantCode: string, schoolRef: string, billNumber: string, amountCents: number, transactionId = this.requestId()): Promise<EcoCashResult> {
    const body = { msisdn: ecocashMsisdn(payer), pin, mercode: merchantCode, schoolref: schoolRef, billano: billNumber, amount: (amountCents / 100).toFixed(2), transactionid: transactionId }
    return this.result(await this.post('wallet', 'SchoolFee', body), transactionId)
  }

  /** Airtime bought from the EcoCash wallet (the payer's PIN) for any number. */
  async airtimeFromWallet(payer: string, pin: string, beneficiary: string, amountCents: number, transactionId = this.requestId()): Promise<EcoCashResult> {
    const body = { msisdn: ecocashMsisdn(payer), msisdn2: ecocashMsisdn(beneficiary), pin, amount: (amountCents / 100).toFixed(2), transactionid: transactionId }
    return this.result(await this.post('wallet', 'AirtimePurchaseEcocash', body), transactionId)
  }

  /** Airtime top-up (PAS), once the money is taken: whole Maloti. */
  async recharge(number: string, amountMaloti: number, transactionId = this.requestId()): Promise<EcoCashResult> {
    const body: Record<string, unknown> = { number: Number(ecocashMsisdn(number)), amount: Math.round(amountMaloti), transactionId, apiKey: this.cfg.apiKey }
    body.checkSum = this.checksum(body)
    return this.result(await this.post('services', 'Recharge', body), transactionId)
  }

  /** A bundle (PAS) for a number: its type, period and cost as the bundle catalogue's price plan says. */
  async purchaseBundle(payer: string, beneficiary: string, bundle: { type: string; period: string; costCents: number }, transactionId = this.requestId()): Promise<EcoCashResult> {
    const body: Record<string, unknown> = {
      number: Number(ecocashMsisdn(payer)), beneficiaryNumber: Number(ecocashMsisdn(beneficiary)), bundleType: bundle.type, bundlePeriod: bundle.period,
      bundleCost: Math.round(bundle.costCents / 100), transactionId, vendor_code: this.cfg.vendorCode, api_key: this.cfg.apiKey,
    }
    body.checksum = this.checksum(body)
    return this.result(await this.post('services', 'PurchaseBundle', body), transactionId)
  }

  /** Whether a number is active and can be recharged (PAS). */
  async numberStatus(number: string, transactionId = this.requestId()): Promise<{ status: string; rechargeable: boolean; raw: Record<string, unknown> }> {
    const raw = await this.post('services', 'QueryNumberStatus', { number: ecocashMsisdn(number), transactionId })
    return { status: String(raw.status ?? ''), rechargeable: /^(true|yes|1)$/i.test(String(raw.isRechargeable ?? '')), raw }
  }

  /** Opens an EcoCash wallet (agent registration). */
  async registerUser(u: { firstName: string; lastName: string; idNumber: string; msisdn: string }, requestId = this.requestId()): Promise<EcoCashResult> {
    const raw = await this.post('wallet', 'UserRegistration', { requestId, firstName: u.firstName, lastName: u.lastName, idNumber: u.idNumber, msisdn: ecocashMsisdn(u.msisdn) })
    return this.result(raw, requestId)
  }

  async payBill(payer: string, pin: string, biller: string, account: string, amountCents: number, extra: { customerName?: string; productType?: string } = {}, requestId = this.requestId()): Promise<EcoCashResult> {
    const raw = await this.post('wallet', 'PayBill', this.common(requestId, {
      msisdn: ecocashMsisdn(payer), pin, billername: biller, account, amount: (amountCents / 100).toFixed(2), msisdn2: '', custName: extra.customerName ?? '', producttype: extra.productType ?? '',
    }))
    return this.result(raw, requestId)
  }
}
