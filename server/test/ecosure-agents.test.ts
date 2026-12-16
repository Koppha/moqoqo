import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addDays, todayMaseru } from '../src/ecosure/account'
import { claimChecksIdle } from '../src/ecosure/claimCheck'
import { requiredClaimDocuments } from '../src/ecosure/claims'
import { sweepLapses, stageFor } from '../src/ecosure/lapse'
import { chatByTitle, lastMessage, N, startTestServer, type TestServer } from './helpers'

// The EcoSure claims checker (Claude reads the documents; the server compares them with the policy and looks for fraud
// signals; staff decide) and lapse prevention (reminders in the EcoSure chat before cover lapses; never takes money).

/** Claude stand-in: answers each document-reading request with the next queued reading. */
class FakeClaude {
  requests: any[] = []
  replies: unknown[] = []
  async create(params: any) {
    this.requests.push(params)
    const reply = this.replies.shift() ?? { documents: [] }
    return { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: JSON.stringify(reply) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as any
  }
}
const reading = (index: number, over: Record<string, unknown> = {}) => ({
  index, kind: 'other', readable: true, deceasedName: null, idNumber: null, dateOfBirth: null, dateOfDeath: null, causeOfDeath: null,
  certificateNumber: null, issuer: null, signsOfAlteration: null, note: null, ...over,
})

let t: TestServer
const claude = new FakeClaude()
let admin: string
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }

const png = (seed: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(seed)])
const uploadId = async (token: string, seed: string) =>
  (await t.call('POST', '/v1/ecosure/uploads', { fileName: `${seed}.png`, contentType: 'image/png', base64: png(seed).toString('base64') }, token)).body.id
const buy = async (token: string, over: Record<string, unknown>) =>
  (await t.call('POST', '/v1/ecosure/policies', {
    productCode: 'FUN-STD', cover: 'family', idNumber: '0101199012345', fullName: 'Lerato Mokhothu', dob: '1990-01-01', gender: 'female',
    beneficiaryName: 'Mme Mokhothu', acceptedTerms: true, pin: '1234', ...over,
  }, token)).body.policy
const backdate = (policyId: string, days: number) => Promise.all([
  t.server.db.query(`UPDATE ecosure_policies SET created_at = now() - make_interval(days => $2) WHERE id = $1`, [policyId, days]),
  t.server.db.query(`UPDATE ecosure_members SET created_at = now() - make_interval(days => $2) WHERE policy_id = $1`, [policyId, days]),
])
const claimDocs = async (token: string, seeds: string[]) => {
  const products = (await t.call('GET', '/v1/ecosure/products')).body
  const labels = requiredClaimDocuments(products.find((p: any) => p.code === 'FUN-STD').claimDocuments, 'natural')
  return Promise.all(labels.map(async (label, i) => ({ label, uploadId: await uploadId(token, seeds[i] ?? `${seeds[0]}-${i}`) })))
}
const adminClaim = async (reference: string) => (await t.call('GET', '/admin/v1/ecosure/claims', undefined, admin)).body.items.find((c: any) => c.reference === reference)
const ecosureChat = async (token: string) => lastMessage(t, token, (await chatByTitle(t, token, 'EcoSure')).id)

beforeAll(async () => {
  t = await startTestServer({ assistantModel: claude })
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
})
afterAll(() => t.close())

describe('EcoSure claims checker', () => {
  let leratoPolicy: any
  let firstRef: string

  it('reads the documents, compares them with the policy and finds nothing wrong', async () => {
    leratoPolicy = await buy(lerato.token, {})
    leratoPolicy = (await t.call('POST', `/v1/ecosure/policies/${leratoPolicy.id}/members`, { name: 'Neo Mokhothu', relationship: 'child', dob: '2015-03-02' }, lerato.token)).body
    await backdate(leratoPolicy.id, 400)
    const death = addDays(todayMaseru(), -3)
    const documents = await claimDocs(lerato.token, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'])
    claude.replies.push({
      documents: documents.map((d, i) =>
        reading(i, d.label === 'Death certificate' ? { kind: 'death_certificate', deceasedName: 'NEO MOKHOTHU', dateOfDeath: death, dateOfBirth: '2015-03-02', certificateNumber: 'DC 1001' } : {}),
      ),
    })
    const neo = leratoPolicy.members.find((m: any) => m.name === 'Neo Mokhothu').id
    const r = await t.call('POST', '/v1/ecosure/claims', { policyId: leratoPolicy.id, memberId: neo, dateOfDeath: death, cause: 'natural', documents, pin: '1234' }, lerato.token)
    expect(r.status).toBe(201)
    firstRef = r.body.reference
    expect(r.body.check).toBeUndefined() // customers never see it
    await claimChecksIdle()

    const c = await adminClaim(firstRef)
    expect(c.check).toMatchObject({ status: 'done', outcome: 'clear', findings: [] })
    expect(c.check.documents.find((d: any) => d.label === 'Death certificate')).toMatchObject({ kind: 'death_certificate', name: 'NEO MOKHOTHU', certificateNumber: 'DC 1001' })
    // Only the documents go to Claude: no policy holder, ID number or member details.
    const req = claude.requests.at(-1)
    expect(req.output_config.format.type).toBe('json_schema')
    expect(req.messages[0].content.filter((b: any) => b.type === 'image')).toHaveLength(documents.length)
    const sent = JSON.stringify(req.messages)
    expect(sent).not.toContain('Lerato')
    expect(sent).not.toContain('0101199012345')
  })

  it('flags the waiting period, a wrong name, a reused file and a repeated certificate', async () => {
    let policy = await buy(thabo.token, { cover: 'single', fullName: 'Thabo Letsie', idNumber: '0202198812345', beneficiaryName: 'Palesa' })
    await backdate(policy.id, 40) // Standard single cover waits 3 months
    policy = (await t.call('GET', '/v1/ecosure/policies', undefined, thabo.token)).body[0]
    const death = addDays(todayMaseru(), -1)
    const documents = await claimDocs(thabo.token, ['a1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7']) // 'a1' is the same file as on the first claim
    claude.replies.push({
      documents: documents.map((d, i) =>
        reading(i, d.label === 'Death certificate' ? { kind: 'death_certificate', deceasedName: 'Someone Else', dateOfDeath: addDays(death, -10), certificateNumber: 'dc1001' } : {}),
      ),
    })
    const r = await t.call('POST', '/v1/ecosure/claims', { policyId: policy.id, memberId: policy.members[0].id, dateOfDeath: death, cause: 'natural', documents, pin: '1234' }, thabo.token)
    expect(r.status).toBe(201)
    await claimChecksIdle()
    const c = await adminClaim(r.body.reference)
    expect(c.check.outcome).toBe('concern')
    const texts = c.check.findings.map((f: any) => f.text).join('\n')
    expect(texts).toContain('3-month waiting period')
    expect(texts).toContain('the name is Someone Else')
    expect(texts).toContain('date of death')
    expect(texts).toContain(`exact same file as one sent with claim ${firstRef}`)
    expect(texts).toContain(`certificate number in this claim was also on claim ${firstRef}`)
    // Logged for AI governance, as a flag (never a decision on the claim).
    const log = (await t.call('GET', '/admin/v1/ai/decisions?model=claim_check', undefined, admin)).body.items
    expect(log[0]).toMatchObject({ model: 'claim_check', outcome: 'flag', shadow: false, summary: expect.stringContaining('concern') })
    expect(c.status).toBe('submitted')
  })

  it('runs again on request; shadow mode hides it from staff; off refuses', async () => {
    const setMode = (mode: string) => t.call('PUT', '/admin/v1/ai/models/claim_check', { mode, params: {}, note: 'testing modes' }, admin)
    const id = (await adminClaim(firstRef)).id
    claude.replies.push({ documents: [] })
    const again = await t.call('POST', `/admin/v1/ecosure/claims/${id}/check`, {}, admin)
    // Nothing read this time ("not read" warnings), and Thabo's claim since reused one of its files.
    expect(again.body.check).toMatchObject({ status: 'done', outcome: 'concern' })
    const texts = again.body.check.findings.map((f: any) => f.text).join(' | ')
    expect(texts).toContain('not read')
    expect(texts).toContain('exact same file')

    expect((await setMode('shadow')).status).toBe(200)
    claude.replies.push({ documents: [] })
    expect((await t.call('POST', `/admin/v1/ecosure/claims/${id}/check`, {}, admin)).body.check).toBeUndefined()
    expect((await t.call('GET', '/admin/v1/ai/decisions?model=claim_check', undefined, admin)).body.items[0].shadow).toBe(true)

    await setMode('off')
    expect((await t.call('POST', `/admin/v1/ecosure/claims/${id}/check`, {}, admin)).status).toBe(403)
    await setMode('active')
  })
})

describe('EcoSure lapse prevention', () => {
  const today = todayMaseru()
  let number: string
  const setPaidUntil = (date: string) => t.server.db.query('UPDATE ecosure_policies SET paid_until = $2 WHERE number = $1', [number, date])

  it('knows which reminder is due', () => {
    const paid = '2026-12-10'
    expect(stageFor('2026-12-06', paid, 3, 7)).toBeNull()
    expect(stageFor('2026-12-07', paid, 3, 7)).toBe('due_soon')
    expect(stageFor('2026-12-10', paid, 3, 7)).toBe('due_soon')
    expect(stageFor('2026-12-11', paid, 3, 7)).toBe('grace')
    expect(stageFor('2026-12-20', paid, 3, 7)).toBeNull() // quiet in the middle of the grace period
    expect(stageFor('2027-01-02', paid, 3, 7)).toBe('last_call') // grace ends 9 January
    expect(stageFor('2027-01-10', paid, 3, 7)).toBe('lapsed')
    expect(stageFor('2027-01-20', paid, 3, 7)).toBeNull()
  })

  it('reminds the holder once per stage, with how much to top up', async () => {
    number = (await t.call('GET', '/v1/ecosure/policies', undefined, lerato.token)).body[0].number
    await setPaidUntil(addDays(today, 2))
    await t.server.db.query('UPDATE users SET balance_cents = 5000 WHERE id = $1', [lerato.user.id]) // M50 for an M84 premium
    expect(await sweepLapses(t.server.ctx, today)).toMatchObject({ sent: 1 })
    const msg = (await ecosureChat(lerato.token)).text
    expect(msg).toContain(`(${number}) is paid until`)
    expect(msg).toContain('top up M34.00')
    expect(await sweepLapses(t.server.ctx, today)).toMatchObject({ sent: 0 }) // once

    await setPaidUntil(addDays(today, -1))
    await sweepLapses(t.server.ctx, today)
    expect((await ecosureChat(lerato.token)).text).toContain('still covered in the grace period')
    await setPaidUntil(addDays(today, -31))
    await sweepLapses(t.server.ctx, today)
    expect((await ecosureChat(lerato.token)).text).toContain('has lapsed')
  })

  it('reminds the sponsor who pays, and the holder near the end', async () => {
    await setPaidUntil(addDays(today, 20))
    const sp = (await t.call('POST', '/v1/ecosure/sponsorships', { msisdn: N.lerato }, thabo.token)).body
    expect((await t.call('POST', `/v1/ecosure/sponsorships/${sp.id}/accept`, undefined, lerato.token)).status).toBe(200)
    await setPaidUntil(addDays(today, -23)) // grace ends in 7 days: the last call
    expect(await sweepLapses(t.server.ctx, today)).toMatchObject({ sent: 1 })
    expect((await ecosureChat(thabo.token)).text).toContain(`Lerato’s EcoSure cover ${number}, which you pay for, lapses after`)
    expect((await ecosureChat(lerato.token)).text).toContain('usually pays it for you')
  })

  it('in shadow mode logs the reminder without sending it', async () => {
    await t.call('PUT', '/admin/v1/ai/models/lapse_prevention', { mode: 'shadow', params: {}, note: 'trying it quietly' }, admin)
    const before = (await ecosureChat(thabo.token)).id
    await setPaidUntil(addDays(today, 1))
    expect(await sweepLapses(t.server.ctx, today)).toEqual({ sent: 0, logged: 1 })
    expect((await ecosureChat(thabo.token)).id).toBe(before)
    const log = (await t.call('GET', '/admin/v1/ai/decisions?model=lapse_prevention', undefined, admin)).body.items
    expect(log[0]).toMatchObject({ shadow: true, summary: expect.stringContaining('due soon reminder to the sponsor') })
  })
})
