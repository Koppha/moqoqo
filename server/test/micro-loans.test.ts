import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LenderGateway, LoanApplication } from '../src/gateways/lender'
import { sweepLoans } from '../src/services/microLoans'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// Micro loans from a lending partner: an explainable limit from wallet activity, the full cost before applying,
// consent and PIN, the partner's decision, money into the wallet, repayments, due-date collection and reminders.

class FakeLender implements LenderGateway {
  readonly name = 'fake'
  applications: LoanApplication[] = []
  repayments: { ref: string; cents: number }[] = []
  decline: string | null = null
  async apply(a: LoanApplication) {
    this.applications.push(a)
    if (this.decline) return { approved: false as const, reason: this.decline }
    return { approved: true as const, partnerRef: `P-${this.applications.length}` }
  }
  async repaid(ref: string, cents: number) {
    this.repayments.push({ ref, cents })
  }
}

let t: TestServer
let lender: FakeLender
let admin: string
let lerato: { token: string; user: any }
const apply = (amount: number, over: Record<string, unknown> = {}) =>
  t.call('POST', '/v1/loans', { productCode: 'QUICK', amount, consent: true, pin: '1234', clientId: crypto.randomUUID(), ...over }, lerato.token)
const today = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)

beforeAll(async () => {
  lender = new FakeLender()
  t = await startTestServer({ lender })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  // A long-standing wallet with money coming in, so the score gives an offer.
  await t.server.db.query(`UPDATE users SET created_at = now() - interval '400 days' WHERE id = $1`, [lerato.user.id])
})
afterAll(() => t.close())

describe('micro loans', () => {
  it('offers a limit with plain reasons, and quotes the full cost', async () => {
    const home = (await t.call('GET', '/v1/loans', undefined, lerato.token)).body
    expect(home.settings).toMatchObject({ enabled: true, products: [expect.objectContaining({ code: 'QUICK' }), expect.objectContaining({ code: 'MONTH' })] })
    expect(home.offer.limit).toBeGreaterThan(0)
    expect(home.offer.factors).toContain('You have had your wallet for a long time')
    expect(JSON.stringify(home.offer)).not.toMatch(/score/i)
    const q = (await t.call('POST', '/v1/loans/quote', { productCode: 'QUICK', amount: 100 }, lerato.token)).body
    expect(q).toMatchObject({ amount: 100, fee: 10, total: 110, termDays: 14 })
    expect((await t.call('POST', '/v1/loans/quote', { productCode: 'QUICK', amount: 900 }, lerato.token)).status).toBe(400)
    const log = (await t.call('GET', '/admin/v1/ai/decisions?model=loan_score', undefined, admin)).body.items
    expect(log[0]).toMatchObject({ model: 'loan_score', outcome: 'allow' })
  })

  it('needs consent and the PIN; the partner gets the wallet summary; the money arrives', async () => {
    expect((await apply(100, { consent: false })).status).toBe(400)
    expect((await apply(100, { pin: '0000' })).body.error.code).toBe('WRONG_PIN')
    expect(lender.applications).toHaveLength(0)
    const before = await balanceOf(t, lerato.token)
    const r = await apply(100)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'active', amount: 100, fee: 10, total: 110, outstanding: 110, reference: expect.stringMatching(/^LN-\d{6}$/) })
    expect(await balanceOf(t, lerato.token)).toBe(before + 100)
    expect(lender.applications[0]).toMatchObject({ amountCents: 10_000, feeCents: 1000, walletSummary: expect.objectContaining({ kycTier: expect.any(Number), factors: expect.any(Array) }) })
    // One loan at a time.
    expect((await t.call('GET', '/v1/loans', undefined, lerato.token)).body.offer).toMatchObject({ limit: 0, reason: expect.stringContaining('Repay loan') })
    expect((await apply(50)).status).toBe(400)
  })

  it('repays in parts, then in full; the partner is told', async () => {
    const loan = (await t.call('GET', '/v1/loans', undefined, lerato.token)).body.loans[0]
    const part = await t.call('POST', `/v1/loans/${loan.id}/repay`, { amount: 40, pin: '1234' }, lerato.token)
    expect(part.body).toMatchObject({ outstanding: 70, repaid: 40, status: 'active' })
    expect((await t.call('POST', `/v1/loans/${loan.id}/repay`, { amount: 500, pin: '1234' }, lerato.token)).status).toBe(400)
    const full = await t.call('POST', `/v1/loans/${loan.id}/repay`, { amount: 70, pin: '1234' }, lerato.token)
    expect(full.body).toMatchObject({ status: 'repaid', outstanding: 0, repayments: [expect.objectContaining({ amount: 40 }), expect.objectContaining({ amount: 70 })] })
    expect(lender.repayments.map((x) => x.cents)).toEqual([4000, 7000])
    // Repaid on time: it now counts in the borrower's favour.
    expect((await t.call('GET', '/v1/loans', undefined, lerato.token)).body.offer.factors).toContain('You repaid a loan on time')
  })

  it('a declined application is recorded with the partner’s reason', async () => {
    lender.decline = 'Not enough history with us yet'
    const r = await apply(60)
    expect(r.body).toMatchObject({ status: 'declined', declineReason: 'Not enough history with us yet', outstanding: 0 })
    lender.decline = null
  })

  it('reminds before the due date once, and collects from the wallet on the day', async () => {
    const r = await apply(50)
    await t.server.db.query(`UPDATE micro_loans SET due_date = $2::date + 2 WHERE id = $1`, [r.body.id, today()])
    const first = await sweepLoans(t.server.ctx, lender)
    expect(first.reminded).toBe(1)
    expect((await sweepLoans(t.server.ctx, lender)).reminded).toBe(0)
    await t.server.db.query(`UPDATE micro_loans SET due_date = $2::date WHERE id = $1`, [r.body.id, today()])
    expect((await sweepLoans(t.server.ctx, lender)).collected).toBe(1)
    const loan = (await t.call('GET', '/v1/loans', undefined, lerato.token)).body.loans.find((l: any) => l.id === r.body.id)
    expect(loan).toMatchObject({ status: 'repaid', repayments: [expect.objectContaining({ auto: true, amount: 55 })] })
  })

  it('the portal lists loans and sets products; EcoSure staff can’t', async () => {
    const list = (await t.call('GET', '/admin/v1/loans', undefined, admin)).body
    expect(list.counts).toMatchObject({ 'status:repaid': 2, 'status:declined': 1 })
    expect(list.items[0].borrower.id).toBe(lerato.user.id)
    const s = (await t.call('GET', '/admin/v1/loan-settings', undefined, admin)).body
    const saved = await t.call('PUT', '/admin/v1/loan-settings', { ...s, partnerName: 'Lesotho MFI', products: [{ ...s.products[0], max: 800 }] }, admin)
    expect(saved.body).toMatchObject({ partnerName: 'Lesotho MFI', products: [expect.objectContaining({ code: 'QUICK', max: 800 })] })
    expect((await t.call('GET', '/v1/loans', undefined, lerato.token)).body.settings.partnerName).toBe('Lesotho MFI')
    const staff = await t.call('POST', '/admin/v1/staff', { email: 'sure@test.local', name: 'Sure Staff', role: 'ecosure' }, admin)
    const es = (await t.call('POST', '/admin/v1/login', { email: 'sure@test.local', password: staff.body.password })).body.token
    expect((await t.call('GET', '/admin/v1/loans', undefined, es)).status).toBe(403)
  })
})
