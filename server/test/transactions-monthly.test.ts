import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { maseruMonth, maseruMonthOf } from '../src/services/transactions'
import { chatByTitle, N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let lerato: { token: string; user: any }
let mme: { token: string; user: any }

beforeAll(async () => {
  t = await startTestServer()
  lerato = await t.login(N.lerato)
  mme = await t.login(N.mme)
  const chatId = (await chatByTitle(t, lerato.token, 'Mme')).id
  const r = await t.call('POST', '/v1/payments/send', { chatId, toUserId: mme.user.id, amount: 40, pin: '1234', kind: 'money', clientId: crypto.randomUUID() }, lerato.token)
  expect(r.status).toBe(200)
})
afterAll(() => t.close())

describe('transactions month by month', () => {
  it('Lesotho months: UTC+2 boundaries', () => {
    expect(maseruMonth('2026-12')).toEqual({ from: new Date('2026-11-30T22:00:00Z'), to: new Date('2026-12-31T22:00:00Z') })
    expect(maseruMonthOf(new Date('2026-11-30T22:30:00Z'))).toBe('2026-12')
    expect(maseruMonthOf(new Date('2026-11-30T21:30:00Z'))).toBe('2026-11')
  })

  it('totals money in and out per month, oldest first, empty months included', async () => {
    const r = await t.call('GET', '/v1/transactions/monthly?months=6', undefined, lerato.token)
    expect(r.status).toBe(200)
    expect(r.body.months).toHaveLength(6)
    const now = r.body.months[5]
    expect(now.month).toBe(maseruMonthOf(new Date()))
    expect(now.moneyOut).toBeGreaterThanOrEqual(40)
    expect(now.count).toBeGreaterThanOrEqual(1)
    for (const m of r.body.months) expect(m.month).toMatch(/^\d{4}-\d{2}$/)
    const months = r.body.months.map((m: { month: string }) => m.month)
    expect([...months].sort()).toEqual(months)
    const mmeNow = (await t.call('GET', '/v1/transactions/monthly?months=1', undefined, mme.token)).body.months[0]
    expect(mmeNow.moneyIn).toBeGreaterThanOrEqual(40)
  })

  it('lists one month only', async () => {
    const month = maseruMonthOf(new Date())
    const r = await t.call('GET', `/v1/transactions?month=${month}`, undefined, lerato.token)
    expect(r.status).toBe(200)
    expect(r.body.some((x: { kind: string; amount: number }) => x.kind === 'send' && x.amount === -40)).toBe(true)
    const { from, to } = maseruMonth(month)
    for (const x of r.body) expect(new Date(x.createdAt) >= from && new Date(x.createdAt) < to).toBe(true)
    expect((await t.call('GET', '/v1/transactions?month=2001-01', undefined, lerato.token)).body).toEqual([])
    expect((await t.call('GET', '/v1/transactions?month=2026-13', undefined, lerato.token)).status).toBe(400)
  })
})
