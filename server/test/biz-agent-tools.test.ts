import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { N, startTestServer, type TestServer } from './helpers'

// EcoCash Business agent tools: an agent sends a customer's KYC upgrade, and a business adds a bank account.

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
let t: TestServer
let agent: { token: string; user: any }
let palesa: { token: string; user: any }
let admin: string
const up = async (token: string) => (await t.call('POST', '/v1/ecosure/uploads', { fileName: 'id.png', contentType: 'image/png', base64: PNG }, token)).body.id
const upgrade = async (over: Record<string, unknown> = {}, token = agent.token) =>
  t.call('POST', '/v1/agent/upgrade', {
    customerMsisdn: N.palesa,
    values: { id_type: 'national_id', id_number: '9511300004', id_photo: await up(agent.token), selfie: await up(agent.token), address: 'Maseru' },
    pin: '1234', clientId: crypto.randomUUID(), ...over,
  }, token)

beforeAll(async () => {
  t = await startTestServer()
  agent = await t.login(N.agent, 'business')
  palesa = await t.login(N.palesa) // tier 1
  admin = await t.adminLogin()
})
afterAll(() => t.close())

describe('agent upgrade', () => {
  it('only agents can send it, and the agent PIN must be right', async () => {
    expect((await upgrade({}, palesa.token)).status).toBe(403)
    expect((await upgrade({ pin: '9999' })).status).toBeGreaterThanOrEqual(400)
  })

  it('refuses photos uploaded by someone else', async () => {
    const theirs = await up(palesa.token)
    const r = await upgrade({ values: { id_type: 'national_id', id_number: '9511300004', id_photo: theirs, selfie: theirs, address: 'Maseru' } })
    expect(r.status).toBeGreaterThanOrEqual(400)
  })

  it('creates the request for the customer; approving it raises their tier; a second one waits', async () => {
    const r = await upgrade()
    expect(r.status).toBe(201)
    expect((await upgrade()).status).toBe(409)
    await t.call('POST', `/admin/v1/service-requests/${r.body.request.id}/decision`, { status: 'approved' }, admin)
    expect((await t.call('GET', '/v1/me', undefined, palesa.token)).body.kycTier).toBe(2)
    // Already tier 2: nothing more to upgrade.
    expect((await upgrade()).status).toBeGreaterThanOrEqual(400)
  })
})

describe('add bank account', () => {
  it('needs the PIN, checks the account and lists it', async () => {
    expect((await t.call('POST', '/v1/bank-accounts', { bankCode: 'SLB', accountNumber: '12345678901', pin: '9999' }, agent.token)).status).toBeGreaterThanOrEqual(400)
    const r = await t.call('POST', '/v1/bank-accounts', { bankCode: 'SLB', accountNumber: '1234 5678 901', pin: '1234' }, agent.token)
    expect(r.status).toBe(201)
    expect(r.body.accountNumber).toBe('12345678901')
    expect((await t.call('POST', '/v1/bank-accounts', { bankCode: 'SLB', accountNumber: '123', pin: '1234' }, agent.token)).status).toBe(400)
    const list = (await t.call('GET', '/v1/bank-accounts', undefined, agent.token)).body
    expect(list.some((a: any) => a.accountNumber === '12345678901')).toBe(true)
  })
})
