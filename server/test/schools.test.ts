import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

let t: TestServer
let lerato: { token: string; user: any }
let school: { token: string; user: any }
let admin: string

beforeAll(async () => {
  t = await startTestServer()
  lerato = await t.login(N.lerato)
  school = await t.login('+26662888031', 'business')
  admin = await t.adminLogin()
})
afterAll(() => t.close())

const pay = (body: Record<string, unknown>) =>
  t.call('POST', '/v1/schools/pay', { merchantCode: '2001', reference: 'LHS-0931', amount: 300, pin: '1234', ...body }, lerato.token)

describe('school fees: a merchant payment with a reference', () => {
  it('lists the demo school with its reference rules', async () => {
    const r = await t.call('GET', '/v1/schools', undefined, lerato.token)
    expect(r.status).toBe(200)
    expect(r.body.schools).toEqual([expect.objectContaining({ code: '2001', name: 'Lesotho High School', referenceLabel: 'Student number' })])
  })

  it('pays the school, and the school sees the reference', async () => {
    const before = await balanceOf(t, school.token)
    const r = await pay({ studentName: 'Thabo Mokhothu' })
    expect(r.status).toBe(200)
    expect(r.body.transaction.amount).toBe(-300)
    expect(r.body.transaction.description).toContain('School fees · LHS-0931 · Thabo Mokhothu')
    expect(await balanceOf(t, school.token)).toBe(before + 300)
    const theirs = (await t.call('GET', '/v1/transactions?limit=1', undefined, school.token)).body[0]
    expect(theirs).toMatchObject({ amount: 300 })
    expect(theirs.description).toContain('LHS-0931')
  })

  it('needs a reference that matches the school’s pattern', async () => {
    expect((await pay({ reference: '' })).body.error.code).toBe('VALIDATION')
    expect((await pay({ reference: 'no spaces allowed' })).body.error.code).toBe('VALIDATION')
  })

  it('portal: edits the list; unlisted schools only when allowed; codes must be merchants', async () => {
    const bad = await t.call('PUT', '/admin/v1/schools', { allowOtherMerchants: false, schools: [{ code: '9999', name: 'Nowhere', referenceLabel: 'Student number', enabled: true }] }, admin)
    expect(bad.status).toBe(404)
    const ok = await t.call('PUT', '/admin/v1/schools', {
      allowOtherMerchants: false,
      schools: [{ code: '2001', name: 'Lesotho High School', referenceLabel: 'Student number', referencePattern: '^LHS-\\d{4}$', enabled: true }],
    }, admin)
    expect(ok.status).toBe(200)
    expect((await pay({ reference: 'ABC' })).body.error.code).toBe('VALIDATION')
    expect((await pay({ reference: 'LHS-1234', amount: 10 })).status).toBe(200)
    // Ha Abia Cafe isn't a listed school, and unlisted ones are off.
    expect((await pay({ merchantCode: '1001', amount: 10 })).body.error.code).toBe('VALIDATION')
  })
})
