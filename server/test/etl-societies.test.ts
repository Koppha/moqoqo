import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { etlNumber, HttpEtlSocieties, type EtlMember, type EtlPayment, type EtlPending, type EtlSocietiesApi, type EtlTransaction } from '../src/gateways/etlSocieties'
import { etlTiming } from '../src/services/societiesEtl'
import { N, startTestServer, type TestServer } from './helpers'

// Mekhatlo served from ETL's societies system: societies, members, balances, payments in and payouts come from ETL
// (here a stand-in), behind the same app contract; chats, loans and applications stay on this server.

const LERATO = etlNumber(N.lerato)
const THABO = etlNumber(N.thabo)

/** An in-memory ETL societies system. */
class FakeEtl implements EtlSocietiesApi {
  societies = new Map([
    ['21734', { societyId: 's-1', societyName: 'CLOUD STUDIO', societyNumber: '21734', merchantNumber: '121486', merchantCode: '121486', status: 1, balance: 2880, numberOfMembers: 3 }],
    ['7896', { societyId: 's-2', societyName: 'Molemi', societyNumber: '7896', merchantNumber: '93665', merchantCode: '93665', status: 1, balance: 152792, numberOfMembers: 25 }],
  ])
  memberData = new Map<string, EtlMember[]>([
    ['21734', [
      { memberId: 'm-l', msisdn: LERATO, firstName: 'Lerato', lastName: 'Mokhothu', role: '1', status: '1', since: '2026-06-04T13:17:45' },
      { memberId: 'm-t', msisdn: THABO, firstName: 'Thabo', lastName: 'Letsie', role: '0', status: '1', since: '2026-06-04T13:17:45' },
      { memberId: 'm-x', msisdn: '62999111', firstName: 'Palesa', lastName: 'Offline', role: '0', status: '1', since: null },
      { memberId: 'm-gone', msisdn: '62999222', firstName: 'Gone', lastName: 'Member', role: '0', status: '0', since: null },
    ]],
    ['7896', [{ memberId: 'm-l2', msisdn: LERATO, firstName: 'Lerato', lastName: 'Mokhothu', role: '0', status: '1', since: null }]],
  ])
  history: EtlTransaction[] = [
    { type: 'Payment', status: '1', msisdn: THABO, amount: 600, at: '2026-12-14 19:29:11.5' },
    { type: 'Withdrawal', status: '1', msisdn: LERATO, amount: 200, at: '2026-12-13 14:09:00' },
  ]
  pending: EtlPending[] = [{ requestId: 'r-1', amount: 350, recipientMsisdn: THABO, societyNumber: '21734', status: '0', message: 'Rent', at: '2026-12-10T17:11:10.73', reference: 'MEKHAPAY-USSD6222364420261210171110' }]
  payments: EtlPayment[] = []
  calls: { what: string; args: unknown[] }[] = []
  failNext: string | null = null

  async societiesOf(msisdn: string) {
    const n = etlNumber(msisdn)
    return [...this.memberData].flatMap(([num, ms]) => ms.filter((m) => m.msisdn === n).map((m) => ({ society: this.societies.get(num)!, role: m.role, status: m.status, since: m.since })))
  }
  async members(num: string) {
    return this.memberData.get(num) ?? []
  }
  async societyHistory(num: string) {
    return num === '21734' ? this.history : []
  }
  async paymentsBy() {
    return this.payments
  }
  async pendings(num: string) {
    return this.pending.filter((p) => p.societyNumber === num)
  }
  async payIn(num: string, msisdn: string, amount: number, reference: string) {
    this.calls.push({ what: 'payIn', args: [num, etlNumber(msisdn), amount, reference] })
    const insufficient = this.failNext === 'insufficient'
    this.failNext = null
    this.payments.push({ at: new Date().toISOString(), amount, status: insufficient ? '2' : '1', message: insufficient ? 'Transaction did not go through, because 99990 There is insufficient balance' : 'ok', reference, merchantCode: '121486' })
  }
  async requestPayout(num: string, recipient: string, initiator: string, amount: number, reference: string) {
    this.calls.push({ what: 'requestPayout', args: [num, etlNumber(recipient), etlNumber(initiator), amount, reference] })
    return true
  }
  async decidePayout(approver: string, requestId: string, pin: string, approve: boolean, reference: string) {
    this.calls.push({ what: 'decidePayout', args: [etlNumber(approver), requestId, pin, approve, reference] })
    const p = this.pending.find((x) => x.requestId === requestId)
    if (p) p.status = approve ? '1' : '2'
  }
  async addMember(num: string, msisdn: string, role: string, approver: string) {
    this.calls.push({ what: 'addMember', args: [num, etlNumber(msisdn), role, etlNumber(approver)] })
    this.memberData.get(num)!.push({ memberId: `m-${etlNumber(msisdn)}`, msisdn: etlNumber(msisdn), firstName: 'New', lastName: 'Person', role, status: '1', since: null })
  }
  async removeMember(num: string, msisdn: string, approver: string) {
    this.calls.push({ what: 'removeMember', args: [num, etlNumber(msisdn), etlNumber(approver)] })
    const m = this.memberData.get(num)!.find((x) => x.msisdn === etlNumber(msisdn))
    if (m) m.status = '0'
  }
  reference(msisdn: string) {
    return `EcoSuperPAY${etlNumber(msisdn)}${Date.now()}${Math.floor(Math.random() * 100)}`
  }
}
let t: TestServer
let etl: FakeEtl
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }
let cloud: any

beforeAll(async () => {
  etlTiming.pollMs = 0
  etl = new FakeEtl()
  t = await startTestServer({ etlSocieties: etl })
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
})
afterAll(() => t.close())

describe('ETL societies client', () => {
  it('calls the proxy: the Swagger path without /etlsocieties, local numbers, never reading passwords', async () => {
    const calls: { url: string; init: any }[] = []
    const fake = (async (url: string, init: any) => {
      calls.push({ url, init })
      if (url.includes('society/members')) {
        return new Response(JSON.stringify({ data: [{ member: { memberId: 'm', msisdn: '62227247', firstName: 'A', lastName: 'B', password: 'secret' }, role: '1', status: '1' }], totalPages: 1 }))
      }
      if (url.includes('operations/request')) return new Response('true')
      return new Response('[]')
    }) as unknown as typeof fetch
    const api = new HttpEtlSocieties({ url: 'https://proxy.test/etl/etlsocieties/live/', header: 'x-api-key', key: 'k', timeoutMs: 1000, refPrefix: 'EcoSuperPAY', approveStatus: '1', rejectStatus: '2' }, fake)
    await api.societiesOf('+26662227247')
    expect(calls[0].url).toBe('https://proxy.test/etl/etlsocieties/live/member/get-societies?msisdn=62227247')
    expect(calls[0].init.headers['x-api-key']).toBe('k')
    const members = await api.members('21734')
    expect(members[0]).toEqual({ memberId: 'm', msisdn: '62227247', firstName: 'A', lastName: 'B', role: '1', status: '1', since: null })
    expect(JSON.stringify(members)).not.toContain('secret')
    expect(await api.requestPayout('21734', '+26662555010', '+26662227247', 350, 'REF1')).toBe(true)
    expect(calls.at(-1)!.url).toBe('https://proxy.test/etl/etlsocieties/live/operations/request')
    expect(JSON.parse(calls.at(-1)!.init.body)).toEqual({ amount: '350.00', societyCode: '21734', msisdn: '62555010', initiatorMsisdn: '62227247', transactionReference: 'REF1' })
    await api.decidePayout('62227247', 'r-1', '1234', false, 'REF1')
    expect(JSON.parse(calls.at(-1)!.init.body)).toEqual({ msisdn: '62227247', requestid: 'r-1', pin: '1234', status: '2', transactionReference: 'REF1' })
    expect(api.reference('+26662227247')).toMatch(/^EcoSuperPAY62227247\d{16}$/)
  })
})

describe('Mekhatlo from ETL', () => {
  it('lists my ETL societies with my role, balance and payouts waiting for me', async () => {
    const list = (await t.call('GET', '/v1/societies', undefined, lerato.token)).body
    expect(list.map((s: any) => [s.code, s.name, s.myRole, s.balance, s.memberCount, s.awaitingMe])).toEqual([
      ['21734', 'CLOUD STUDIO', 'signatory', 2880, 3, 1],
      ['7896', 'Molemi', 'member', 152792, 25, 0],
    ])
    cloud = list[0]
    // Local-only demo societies aren't shown while Mekhatlo comes from ETL.
    expect(list).toHaveLength(2)
  })

  it('shows members (ours and ETL-only), recent money and pending payouts', async () => {
    const d = (await t.call('GET', `/v1/societies/${cloud.id}`, undefined, lerato.token)).body
    expect(d).toMatchObject({ source: 'etl', approvalPin: 'mekhatlo', myRole: 'signatory', memberCount: 3 })
    expect(d.members.map((m: any) => [m.user.name, m.role])).toEqual([
      ['Lerato Mokhothu', 'signatory'],
      ['Palesa Offline', 'member'],
      [expect.stringMatching(/Thabo/), 'member'],
    ])
    expect(d.members.find((m: any) => m.user.name === 'Palesa Offline').user.id).toBe('etl-m-x')
    expect(d.recent.map((r: any) => [r.amount, r.label])).toEqual([[600, 'Contribution'], [-200, 'Payout']])
    expect(d.transfers[0]).toMatchObject({ id: 'etl-21734-r-1', amount: 350, status: 'pending', canDecide: true, note: 'Rent' })
    // A plain member sees no pending payouts and can't manage members.
    const asThabo = (await t.call('GET', `/v1/societies/${cloud.id}`, undefined, thabo.token)).body
    expect(asThabo).toMatchObject({ myRole: 'member', transfers: [] })
    expect((await t.call('POST', `/v1/societies/${cloud.id}/members`, { to: '62888777' }, thabo.token)).status).toBe(403)
  })

  it('pays in through ETL after the app PIN, and reports ETL’s result', async () => {
    expect((await t.call('POST', `/v1/societies/${cloud.id}/contributions`, { amount: 50, pin: '0000' }, lerato.token)).body.error.code).toBe('WRONG_PIN')
    expect(etl.calls.filter((c) => c.what === 'payIn')).toHaveLength(0)
    const r = await t.call('POST', `/v1/societies/${cloud.id}/contributions`, { amount: 50, pin: '1234' }, lerato.token)
    expect(r.status).toBe(200)
    expect(r.body.transaction).toMatchObject({ amount: -50, counterpartyName: 'CLOUD STUDIO', description: 'CLOUD STUDIO · contribution' })
    expect(etl.calls.at(-1)).toMatchObject({ what: 'payIn', args: ['21734', LERATO, 50, expect.stringMatching(/^EcoSuperPAY62000021/)] })
    etl.failNext = 'insufficient'
    expect((await t.call('POST', `/v1/societies/${cloud.id}/contributions`, { amount: 9999, pin: '1234' }, lerato.token)).body.error.code).toBe('INSUFFICIENT_FUNDS')
    const rows = await t.server.db.query<{ status: string }>('SELECT status FROM etl_society_payments ORDER BY created_at')
    expect(rows.map((x) => x.status)).toEqual(['paid', 'failed'])
  })

  it('executives ask for payouts and approve with the PIN, which goes to ETL', async () => {
    const asked = await t.call('POST', `/v1/societies/${cloud.id}/transfers`, { to: N.thabo, amount: 100, pin: '1234', clientId: 'c1' }, lerato.token)
    expect(asked.status).toBe(201)
    expect(asked.body).toMatchObject({ status: 'pending', amount: 100 })
    expect(etl.calls.at(-1)).toMatchObject({ what: 'requestPayout', args: ['21734', THABO, LERATO, 100, expect.any(String)] })
    const before = etl.calls.length
    expect((await t.call('POST', `/v1/societies/${cloud.id}/transfers`, { to: N.thabo, amount: 99999, pin: '1234', clientId: 'c2' }, lerato.token)).status).toBeGreaterThanOrEqual(400)
    expect(etl.calls.length).toBe(before) // more than the society has: refused before ETL

    const ok = await t.call('POST', '/v1/society-transfers/etl-21734-r-1/approve', { pin: '4321' }, lerato.token)
    expect(ok.body).toMatchObject({ status: 'paid', amount: 350 })
    expect(etl.calls.at(-1)).toMatchObject({ what: 'decidePayout', args: [LERATO, 'r-1', '4321', true, 'MEKHAPAY-USSD6222364420261210171110'] })
    expect((await t.call('POST', '/v1/society-transfers/etl-21734-r-1/approve', { pin: '4321' }, lerato.token)).status).toBe(409)
    expect((await t.call('POST', '/v1/society-transfers/etl-21734-r-1/approve', { pin: '4321' }, thabo.token)).status).toBe(403)
  })

  it('executives add and remove members in ETL', async () => {
    const added = await t.call('POST', `/v1/societies/${cloud.id}/members`, { to: '6288 8777' }, lerato.token)
    expect(added.status).toBe(200)
    expect(etl.calls.at(-1)).toMatchObject({ what: 'addMember', args: ['21734', '62888777', '0', LERATO] })
    expect((await t.call('DELETE', `/v1/societies/${cloud.id}/members/etl-m-x`, undefined, lerato.token)).status).toBe(200)
    expect(etl.calls.at(-1)).toMatchObject({ what: 'removeMember', args: ['21734', '62999111', LERATO] })
    expect((await t.call('DELETE', `/v1/societies/${cloud.id}/members/etl-m-gone`, undefined, lerato.token)).status).toBe(404)
  })

  it('loans can’t pay out of an ETL society yet', async () => {
    const [s] = await t.server.db.query<{ etl_number: string; loans_enabled: boolean }>('SELECT etl_number, loans_enabled FROM societies WHERE id = $1', [cloud.id])
    expect(s).toEqual({ etl_number: '21734', loans_enabled: false })
  })
})

describe('Mekhatlo from ETL, with changes switched off', () => {
  it('shows societies but refuses payments, payouts and member changes', async () => {
    const fake = new FakeEtl()
    const ro = await startTestServer({ etlSocieties: fake }, {
      etlSocieties: { url: 'https://proxy.test', header: null, key: null, timeoutMs: 1000, refPrefix: 'EcoSuperPAY', approveStatus: '1', rejectStatus: '2', approvalPin: 'mekhatlo', allowWrites: false },
    })
    try {
      const me = await ro.login(N.lerato)
      const [s] = (await ro.call('GET', '/v1/societies', undefined, me.token)).body
      expect(s.code).toBe('21734')
      expect((await ro.call('POST', `/v1/societies/${s.id}/contributions`, { amount: 5, pin: '1234' }, me.token)).status).toBe(403)
      expect((await ro.call('POST', `/v1/societies/${s.id}/members`, { to: '62888777' }, me.token)).status).toBe(403)
      expect((await ro.call('POST', '/v1/society-transfers/etl-21734-r-1/approve', { pin: '1234' }, me.token)).status).toBe(403)
      expect(fake.calls).toEqual([])
    } finally {
      await ro.close()
    }
  })
})
