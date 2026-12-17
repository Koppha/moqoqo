import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { balanceOf, N, startTestServer, type TestServer } from './helpers'

// Events & tickets: events and tiers are made in the portal; buyers pay with the PIN within each tier's sale window;
// the organiser gets the money less ETL's commission; each seat is a ticket checked in once at the gate; a cancelled
// event is refunded.

let t: TestServer
let admin: string
let lerato: { token: string; user: any }
let thabo: { token: string; user: any }
let palesa: { token: string; user: any }
let cafe: { token: string; user: any }

const day = 86_400_000
const at = (ms: number) => new Date(Date.now() + ms).toISOString()
const bal = async (u: { token: string }) => Math.round((await balanceOf(t, u.token)) * 100)

async function makeEvent(extra: Record<string, unknown> = {}) {
  const r = await t.call('POST', '/admin/v1/tickets/events', {
    title: 'Test Fest', categoryId: 'music', mode: 'venue', venue: 'Setsoto Stadium, Maseru', startsAt: at(3 * day), endsAt: at(3 * day + 6 * 3_600_000),
    description: 'A test event', imageUrl: '', organiser: '1001', published: true, ...extra,
  }, admin)
  expect(r.status).toBe(201)
  return r.body
}
const tier = async (eventId: string, extra: Record<string, unknown> = {}) => {
  const r = await t.call('POST', `/admin/v1/tickets/events/${eventId}/tiers`, { name: 'General', price: 100, quantity: 5, saleStarts: at(-day), saleEnds: at(2 * day), ...extra }, admin)
  expect(r.status).toBe(200)
  return r.body
}
const buy = (eventId: string, items: { tierId: string; quantity: number }[], token = lerato.token) =>
  t.call('POST', '/v1/tickets/orders', { eventId, items, pin: '1234', clientId: crypto.randomUUID() }, token)

beforeAll(async () => {
  t = await startTestServer()
  admin = await t.adminLogin()
  lerato = await t.login(N.lerato)
  thabo = await t.login(N.thabo)
  palesa = await t.login(N.palesa)
  cafe = await t.login(N.cafe, 'business')
})
afterAll(() => t.close())

describe('Events & tickets', () => {
  it('lists published events with filters; demo events are seeded', async () => {
    const home = (await t.call('GET', '/v1/tickets/events', undefined, lerato.token)).body
    expect(home.categories.map((c: any) => c.id)).toContain('music')
    expect(home.maxPerOrder).toBe(10)
    expect(home.events.some((e: any) => e.title === 'Digital Skills Webinar (demo)')).toBe(true)
    const e = await makeEvent({ title: 'Hidden Gala', published: false })
    await tier(e.id)
    const online = (await t.call('GET', '/v1/tickets/events?mode=online', undefined, lerato.token)).body.events
    expect(online.every((x: any) => x.mode === 'online')).toBe(true)
    expect((await t.call('GET', '/v1/tickets/events?q=gala', undefined, lerato.token)).body.events).toHaveLength(0)
    expect((await t.call('GET', `/v1/tickets/events/${e.id}`, undefined, lerato.token)).status).toBe(404)
  })

  it('admin CRUD: event, tiers; organiser must be a merchant', async () => {
    const base = { title: 'X Party', mode: 'venue', venue: 'Here', startsAt: at(day), endsAt: at(day + 1000), description: '', published: true }
    expect((await t.call('POST', '/admin/v1/tickets/events', { ...base, categoryId: 'music', organiser: N.lerato }, admin)).status).toBe(400)
    expect((await t.call('POST', '/admin/v1/tickets/events', { ...base, categoryId: 'nope', organiser: '1001' }, admin)).status).toBe(400)
    const e = await makeEvent({ title: 'CRUD Night' })
    expect(e.organiserUser.id).toBe(cafe.user.id)
    let a = await tier(e.id, { name: 'VIP', price: 300, quantity: 10 })
    expect(a.tiers).toHaveLength(1)
    a = (await t.call('PUT', `/admin/v1/tickets/tiers/${a.tiers[0].id}`, { name: 'VIP lounge', price: 320, quantity: 12, saleStarts: at(-day), saleEnds: at(day) }, admin)).body
    expect(a.tiers[0]).toMatchObject({ name: 'VIP lounge', price: 320, quantity: 12, state: 'on_sale' })
    const up = await t.call('PUT', `/admin/v1/tickets/events/${e.id}`, { title: 'CRUD Night 2', categoryId: 'entertainment', mode: 'online', startsAt: at(day), endsAt: at(day + 3_600_000), description: 'Moved online', organiser: '1001', published: true }, admin)
    expect(up.body).toMatchObject({ title: 'CRUD Night 2', mode: 'online', categoryId: 'entertainment' })
    a = (await t.call('DELETE', `/admin/v1/tickets/tiers/${a.tiers[0].id}`, undefined, admin)).body
    expect(a.tiers).toHaveLength(0)
    expect((await t.call('GET', '/admin/v1/tickets/events', undefined, admin)).body.some((x: any) => x.id === e.id)).toBe(true)
  })

  it('buys within the sale window: tickets issued, stock goes down, organiser paid less commission', async () => {
    const e = await makeEvent()
    const tierId = (await tier(e.id, { name: 'General', price: 100, quantity: 5 })).tiers[0].id
    const [b0, o0] = [await bal(lerato), await bal(cafe)]
    const r = await buy(e.id, [{ tierId, quantity: 2 }])
    expect(r.status).toBe(201)
    expect(r.body.total).toBe(200)
    expect(r.body.tickets).toHaveLength(2)
    expect(r.body.tickets[0]).toMatchObject({ tier: 'General', price: 100, status: 'valid', holder: 'Lerato Mokhothu' })
    expect(r.body.tickets[0].qr).toBe(`moqoqo://ticket/${r.body.tickets[0].code}`)
    expect(new Set(r.body.tickets.map((x: any) => x.code)).size).toBe(2)
    expect(await bal(lerato)).toBe(b0 - 20000)
    expect(await bal(cafe)).toBe(o0 + 19000) // 5% commission
    const detail = (await t.call('GET', `/v1/tickets/events/${e.id}`, undefined, lerato.token)).body
    expect(detail.tiers[0]).toMatchObject({ sold: 2, left: 3 })
    const mine = (await t.call('GET', '/v1/tickets/mine', undefined, lerato.token)).body
    expect(mine.upcoming.filter((x: any) => x.event.id === e.id)).toHaveLength(2)
    expect((await t.call('GET', `/v1/tickets/ticket/${r.body.tickets[0].id}`, undefined, lerato.token)).body.code).toBe(r.body.tickets[0].code)
    expect((await t.call('GET', `/v1/tickets/ticket/${r.body.tickets[0].id}`, undefined, thabo.token)).status).toBe(404)
    expect((await t.call('GET', `/admin/v1/tickets/events/${e.id}`, undefined, admin)).body.sales).toMatchObject({ sold: 2, revenue: 200, commission: 10 })
  })

  it('refuses sold out, not yet on sale, ended, over the max, wrong tier and insufficient funds', async () => {
    const e = await makeEvent()
    await tier(e.id, { name: 'Few', price: 50, quantity: 1 })
    await tier(e.id, { name: 'Later', price: 50, quantity: 10, saleStarts: at(day), saleEnds: at(2 * day) })
    await tier(e.id, { name: 'Early bird', price: 40, quantity: 10, saleStarts: at(-3 * day), saleEnds: at(-day) })
    await tier(e.id, { name: 'Big', price: 10, quantity: 100 })
    const ev = await tier(e.id, { name: 'Pricey', price: 90, quantity: 10 })
    const id = (n: string) => ev.tiers.find((y: any) => y.name === n).id
    expect((await buy(e.id, [{ tierId: id('Few'), quantity: 2 }])).status).toBe(409)
    expect((await buy(e.id, [{ tierId: id('Few'), quantity: 1 }])).status).toBe(201)
    const sold = await buy(e.id, [{ tierId: id('Few'), quantity: 1 }])
    expect(sold.status).toBe(409)
    expect(sold.body.error.message).toMatch(/sold out/)
    expect((await buy(e.id, [{ tierId: id('Later'), quantity: 1 }])).body.error.message).toMatch(/go on sale/)
    expect((await buy(e.id, [{ tierId: id('Early bird'), quantity: 1 }])).body.error.message).toMatch(/no longer on sale/)
    expect((await buy(e.id, [{ tierId: id('Big'), quantity: 11 }])).status).toBe(400)
    const other = await makeEvent()
    const otherTier = (await tier(other.id)).tiers[0].id
    expect((await buy(e.id, [{ tierId: otherTier, quantity: 1 }])).status).toBe(404)
    const before = await bal(palesa)
    const poor = await buy(e.id, [{ tierId: id('Pricey'), quantity: 1 }], palesa.token)
    expect(poor.status).toBe(422)
    expect(poor.body.error.code).toBe('INSUFFICIENT_FUNDS')
    expect(await bal(palesa)).toBe(before)
    expect((await t.call('GET', `/admin/v1/tickets/events/${e.id}`, undefined, admin)).body.tiers.find((x: any) => x.name === 'Pricey').sold).toBe(0)
  })

  it('gate check: staff only, once per ticket, wrong event, unknown code; portal can look up and check in', async () => {
    const e = await makeEvent()
    const other = await makeEvent({ title: 'Other Night' })
    const tierId = (await tier(e.id)).tiers[0].id
    const otherTier = (await tier(other.id)).tiers[0].id
    const [ticket] = (await buy(e.id, [{ tierId, quantity: 1 }])).body.tickets
    const [elsewhere] = (await buy(other.id, [{ tierId: otherTier, quantity: 1 }])).body.tickets
    const check = (code: string, token = thabo.token, eventId = e.id) => t.call('POST', '/v1/tickets/check', { eventId, code }, token)

    expect((await check(ticket.qr)).status).toBe(403)
    const staff = await t.call('POST', `/admin/v1/tickets/events/${e.id}/staff`, { phone: N.thabo }, admin)
    expect(staff.body.gateStaff.map((u: any) => u.id)).toContain(thabo.user.id)
    expect((await t.call('GET', '/v1/tickets/events', undefined, thabo.token)).body.gateEvents.map((g: any) => g.id)).toContain(e.id)
    expect((await t.call('GET', `/v1/tickets/events/${e.id}`, undefined, thabo.token)).body.gateStaff).toBe(true)

    const first = await check(ticket.qr)
    expect(first.body).toMatchObject({ result: 'valid', ticket: { code: ticket.code, status: 'used' } })
    const again = await check(ticket.code.toLowerCase())
    expect(again.body.result).toBe('used')
    expect(again.body.usedAt).toBeTruthy()
    expect((await check(elsewhere.code)).body.result).toBe('wrong_event')
    expect((await check('TK-NOTREAL1')).body.result).toBe('not_found')

    expect((await t.call('POST', '/admin/v1/tickets/check', { code: elsewhere.code }, admin)).body.result).toBe('valid')
    expect((await t.call('GET', `/v1/tickets/ticket/${elsewhere.id}`, undefined, lerato.token)).body.status).toBe('valid')
    expect((await t.call('POST', '/admin/v1/tickets/check', { code: elsewhere.code, checkIn: true }, admin)).body.ticket.status).toBe('used')
    expect((await t.call('POST', '/admin/v1/tickets/check', { code: elsewhere.code }, admin)).body.result).toBe('used')

    await t.call('DELETE', `/admin/v1/tickets/events/${e.id}/staff/${thabo.user.id}`, undefined, admin)
    expect((await check(ticket.code)).status).toBe(403)
  })

  it('refunding a cancelled event gives valid tickets back from the organiser and ETL, and voids them', async () => {
    const e = await makeEvent({ title: 'Rain Fest' })
    const tierId = (await tier(e.id, { price: 200, quantity: 10 })).tiers[0].id
    const [b0, o0] = [await bal(lerato), await bal(cafe)]
    const order = (await buy(e.id, [{ tierId, quantity: 2 }])).body
    expect(await bal(lerato)).toBe(b0 - 40000)
    // One ticket was already used at the gate: only the other comes back.
    await t.call('POST', '/admin/v1/tickets/check', { code: order.tickets[0].code, checkIn: true }, admin)
    const r = await t.call('POST', `/admin/v1/tickets/events/${e.id}/refund`, { note: 'Called off for the weather' }, admin)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ tickets: 1, amount: 200 })
    expect(r.body.event.status).toBe('cancelled')
    expect(await bal(lerato)).toBe(b0 - 20000)
    expect(await bal(cafe)).toBe(o0 + 38000 - 19000)
    const mine = (await t.call('GET', '/v1/tickets/mine', undefined, lerato.token)).body
    expect(mine.past.find((x: any) => x.id === order.tickets[1].id).status).toBe('refunded')
    expect((await buy(e.id, [{ tierId, quantity: 1 }])).status).toBe(404)
    expect(JSON.stringify((await t.call('GET', '/admin/v1/audit', undefined, admin)).body)).toContain('tickets.event.refund')
  })

  it('reports and ratings', async () => {
    const e = await makeEvent({ startsAt: at(-3_600_000), endsAt: at(3_600_000) })
    const tierId = (await tier(e.id, { saleEnds: at(3_600_000) })).tiers[0].id
    expect((await t.call('POST', `/v1/tickets/events/${e.id}/rate`, { stars: 5 }, lerato.token)).status).toBe(403)
    await buy(e.id, [{ tierId, quantity: 1 }])
    const rated = await t.call('POST', `/v1/tickets/events/${e.id}/rate`, { stars: 4, comment: 'Great' }, lerato.token)
    expect(rated.body).toMatchObject({ rating: { average: 4, count: 1 }, myRating: 4 })
    expect((await t.call('POST', `/v1/tickets/events/${e.id}/report`, { reason: 'spam' }, thabo.token)).status).toBe(200)
    expect((await t.call('POST', `/v1/tickets/events/${e.id}/report`, { reason: 'spam' }, thabo.token)).status).toBe(409)
    const report = (await t.call('GET', '/admin/v1/tickets/reports', undefined, admin)).body.find((x: any) => x.event.id === e.id)
    expect(report).toMatchObject({ reason: 'spam', resolved: false })
    await t.call('POST', `/admin/v1/tickets/reports/${report.id}/resolve`, {}, admin)
    expect((await t.call('GET', '/admin/v1/tickets/summary', undefined, admin)).body.ticketsSold30d).toBeGreaterThan(0)
  })

  it('settings: commission and booking fee apply to new orders', async () => {
    const s = (await t.call('GET', '/admin/v1/tickets/settings', undefined, admin)).body
    expect(s.commissionPercent).toBe(5)
    expect((await t.call('PUT', '/admin/v1/tickets/settings', { ...s, commissionPercent: 10, feePerOrder: 2 }, admin)).status).toBe(200)
    const e = await makeEvent()
    const tierId = (await tier(e.id, { price: 100 })).tiers[0].id
    const [b0, o0] = [await bal(lerato), await bal(cafe)]
    const r = await buy(e.id, [{ tierId, quantity: 1 }])
    expect(r.body).toMatchObject({ total: 102, fee: 2 })
    expect(await bal(lerato)).toBe(b0 - 10200)
    expect(await bal(cafe)).toBe(o0 + 9000)
    await t.call('PUT', '/admin/v1/tickets/settings', s, admin)
  })
})
