// ETL's societies system (Mekhatlo), through ETL's external proxy:
//   {ETL_SOCIETIES_URL}/<path>, where ETL_SOCIETIES_URL = https://dt-externalproxy-1.etl.co.ls/etl/etlsocieties/live and
//   <path> is the Swagger path without its leading /etlsocieties (Swagger: http://10.3.10.52:8448/swagger-ui).
// Numbers go to ETL in local form (62227247). Codes seen on the live system (2026-12-14):
//   member role "0" member, "1" and "2" executives (to confirm which approves); member status "1" active, "0" removed;
//   payment status "1" went through, "2" failed (with ETL's message); pending payout status "0".
// Not yet confirmed with ETL, so settings: the approval status values, and which PIN an approval takes.
// Reads were checked against the live system; the calls that move money (pinless, request, approval) and change
// members were written from the Swagger only and are covered by tests against a stand-in.

export interface EtlSociety {
  societyId: string
  societyName: string
  societyNumber: string
  merchantNumber: string
  merchantCode: string
  status: number
  /** Maloti, as ETL sends it ("152792"). */
  balance: number
  numberOfMembers: number
}
export interface EtlMembership { society: EtlSociety; role: string; status: string; since: string | null }
export interface EtlMember { memberId: string; msisdn: string; firstName: string; lastName: string; role: string; status: string; since: string | null }
export interface EtlTransaction { type: 'Payment' | 'Withdrawal' | string; status: string; msisdn: string; amount: number; at: string }
export interface EtlPayment { at: string; amount: number; status: string; message: string; reference: string | null; merchantCode: string }
export interface EtlPending { requestId: string; amount: number; recipientMsisdn: string; societyNumber: string; status: string; message: string; at: string; reference: string }

export interface EtlSocietiesConfig {
  url: string
  /** Header and key, when ETL's proxy asks for one in production. */
  header: string | null
  key: string | null
  timeoutMs: number
  /** Prefix of our payment references, so ETL can tell the super app's payments apart (USSD: MEKHAPAY-USSD). */
  refPrefix: string
  approveStatus: string
  rejectStatus: string
}

export interface EtlSocietiesApi {
  societiesOf(msisdn: string): Promise<EtlMembership[]>
  members(societyNumber: string): Promise<EtlMember[]>
  societyHistory(societyNumber: string): Promise<EtlTransaction[]>
  paymentsBy(msisdn: string): Promise<EtlPayment[]>
  pendings(societyNumber: string, msisdn: string): Promise<EtlPending[]>
  /** Takes `amount` from the member's EcoCash wallet into the society (ETL's pinless payment). */
  payIn(societyNumber: string, msisdn: string, amount: number, reference: string): Promise<void>
  /** An executive asks for a payout to `recipient`; other executives approve it. */
  requestPayout(societyNumber: string, recipient: string, initiator: string, amount: number, reference: string): Promise<boolean>
  decidePayout(approver: string, requestId: string, pin: string, approve: boolean, reference: string): Promise<void>
  addMember(societyNumber: string, msisdn: string, role: string, approver: string): Promise<void>
  removeMember(societyNumber: string, msisdn: string, approver: string): Promise<void>
  /** A reference for a new payment or payout: prefix + number + time, like ETL's own. */
  reference(msisdn: string): string
}

export class EtlSocietiesError extends Error {
  constructor(message: string, readonly status: number, readonly body: string) {
    super(message)
  }
}

/** +26662227247 or 62227247 → 62227247. */
export const etlNumber = (msisdn: string) => msisdn.replace(/\D/g, '').replace(/^266(?=\d{8}$)/, '')

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim()
const num = (v: unknown) => {
  const n = Number(str(v).replace(/,/g, ''))
  return Number.isFinite(n) ? n : 0
}

function toSociety(s: Record<string, unknown>): EtlSociety {
  return {
    societyId: str(s.societyId),
    societyName: str(s.societyName),
    societyNumber: str(s.societyNumber ?? s.societyCode),
    merchantNumber: str(s.merchantNumber),
    merchantCode: str(s.merchantCode),
    status: num(s.status),
    balance: num(s.balance),
    numberOfMembers: num(s.numberOfMembers),
  }
}

export class HttpEtlSocieties implements EtlSocietiesApi {
  constructor(private readonly cfg: EtlSocietiesConfig, private readonly fetchFn: typeof fetch = fetch) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = `${this.cfg.url.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}${query ? `?${new URLSearchParams(query)}` : ''}`
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.cfg.header && this.cfg.key) headers[this.cfg.header] = this.cfg.key
    const res = await this.fetchFn(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    })
    const text = await res.text()
    if (!res.ok) throw new EtlSocietiesError(`ETL societies ${path}: HTTP ${res.status}`, res.status, text.slice(0, 300))
    if (!text.trim()) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      return text as T
    }
  }

  async societiesOf(msisdn: string): Promise<EtlMembership[]> {
    const rows = await this.call<{ societyData: Record<string, unknown>; memberData: Record<string, unknown> }[]>('GET', 'member/get-societies', undefined, { msisdn: etlNumber(msisdn) })
    return (rows ?? []).map((r) => ({
      society: toSociety(r.societyData ?? {}),
      role: str(r.memberData?.role),
      status: str(r.memberData?.status),
      since: str(r.memberData?.date) || null,
    }))
  }

  async members(societyNumber: string): Promise<EtlMember[]> {
    const out: EtlMember[] = []
    for (let page = 0; page < 40; page++) {
      const r = await this.call<{ data: { member: Record<string, unknown>; role: unknown; status: unknown }[]; totalPages: number }>('GET', 'society/members', undefined, {
        code: societyNumber,
        page: String(page),
        pageSize: '100',
      })
      for (const m of r?.data ?? []) {
        // The member record also carries ETL's password field: it is never read or kept here.
        out.push({
          memberId: str(m.member?.memberId),
          msisdn: etlNumber(str(m.member?.msisdn)),
          firstName: str(m.member?.firstName),
          lastName: str(m.member?.lastName),
          role: str(m.role),
          status: str(m.status),
          since: str(m.member?.creationDate) || null,
        })
      }
      if (!r || page + 1 >= (r.totalPages ?? 1)) break
    }
    return out
  }

  async societyHistory(societyNumber: string): Promise<EtlTransaction[]> {
    const rows = await this.call<Record<string, unknown>[]>('POST', 'transactions/society/history-full', { societyCode: societyNumber })
    return (rows ?? []).map((t) => ({ type: str(t.paymentType), status: str(t.status), msisdn: etlNumber(str(t.msisdn)), amount: num(t.amount), at: str(t.transferOn) }))
  }

  async paymentsBy(msisdn: string): Promise<EtlPayment[]> {
    const rows = await this.call<Record<string, unknown>[]>('GET', 'payment/find-by-msisdn/', undefined, { msisdn: etlNumber(msisdn) })
    return (rows ?? []).map((p) => ({
      at: str(p.paymentDate),
      amount: num(p.amount),
      status: str(p.status),
      message: str(p.message),
      reference: str(p.transactionReference) || null,
      merchantCode: str(p.merchantCode),
    }))
  }

  async pendings(societyNumber: string, msisdn: string): Promise<EtlPending[]> {
    const rows = await this.call<Record<string, unknown>[]>('POST', 'operations/pendings', { societyCode: societyNumber, msisdn: etlNumber(msisdn) })
    return (rows ?? []).map((p) => ({
      requestId: str(p.requestId),
      amount: num(p.amount),
      recipientMsisdn: etlNumber(str(p.recipientMsisdn)),
      societyNumber: str(p.societyNumber),
      status: str(p.status),
      message: str(p.requestMessage),
      at: str(p.dateOfRequest),
      reference: str(p.transactionReference),
    }))
  }

  async payIn(societyNumber: string, msisdn: string, amount: number, reference: string): Promise<void> {
    await this.call('POST', 'operations/pinless', { amount: amount.toFixed(2), societyCode: societyNumber, msisdn: etlNumber(msisdn), transactionReference: reference })
  }

  async requestPayout(societyNumber: string, recipient: string, initiator: string, amount: number, reference: string): Promise<boolean> {
    const ok = await this.call<unknown>('POST', 'operations/request', {
      amount: amount.toFixed(2),
      societyCode: societyNumber,
      msisdn: etlNumber(recipient),
      initiatorMsisdn: etlNumber(initiator),
      transactionReference: reference,
    })
    return ok === true || ok === 'true'
  }

  async decidePayout(approver: string, requestId: string, pin: string, approve: boolean, reference: string): Promise<void> {
    await this.call('POST', 'operations/approval', {
      msisdn: etlNumber(approver),
      requestid: requestId,
      pin,
      status: approve ? this.cfg.approveStatus : this.cfg.rejectStatus,
      transactionReference: reference,
    })
  }

  async addMember(societyNumber: string, msisdn: string, role: string, approver: string): Promise<void> {
    await this.call('POST', 'society/add-member-minimal', { msisdn: etlNumber(msisdn), role, approverMsisdn: etlNumber(approver), societyCode: societyNumber })
  }

  async removeMember(societyNumber: string, msisdn: string, approver: string): Promise<void> {
    await this.call('POST', 'society/member/deactivate', { msisdn: etlNumber(msisdn), societyCode: societyNumber, approverMsisdn: etlNumber(approver) })
  }

  reference(msisdn: string): string {
    const t = new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\D/g, '').slice(0, 14) // Maseru time, like ETL's
    // Two random digits after the time, so two payments in the same second differ.
    return `${this.cfg.refPrefix}${etlNumber(msisdn)}${t}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`
  }
}
