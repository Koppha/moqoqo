import { useEffect, useState, type FormEvent } from 'react'
import type { AdminTicketEvent, TicketCheckResult, TicketEventBody, TicketSettings, TicketTier, TicketTierBody } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useAuth } from '../auth'
import { Dialog } from '../components/Dialog'
import { useToast } from '../components/Toast'
import { Button, Card, ErrorState, ListState, Loading, PageHeader, ReadOnlyNotice, WriteButton } from '../components/ui'
import { formatCount } from '../format'
import { useAsync } from '../useAsync'

// Events & tickets (mini app, modelled on ecoticket.co.ls): events and their ticket types, gate staff, sales,
// ticket check-in, reports from customers, refunds for cancelled events, and the commission/fee settings.

const M = (n: number) => `M${n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const local = (iso: string | null | undefined) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '')
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : '')
const STATE_LABEL: Record<TicketTier['state'], string> = { on_sale: 'On sale', not_yet: 'Not yet on sale', ended: 'Sales ended', sold_out: 'Sold out' }
const REASON_LABEL = { cancelled: 'Cancelled', fraudulent: 'Looks like a scam', spam: 'Spam', other: 'Something else' } as const
const RESULT_LABEL: Record<TicketCheckResult['result'], string> = {
  valid: 'Valid', used: 'Already used', refunded: 'Refunded: not valid', wrong_event: 'Another event', not_found: 'No ticket with that code',
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  )
}

const statusChip = (e: AdminTicketEvent) =>
  e.status === 'cancelled' ? <span className="chip chip-danger">Cancelled</span>
    : new Date(e.endsAt) < new Date() ? <span className="chip chip-neutral">Ended</span>
      : e.published ? <span className="chip chip-ok">Selling</span> : <span className="chip chip-neutral">Hidden</span>

export function TicketsPage() {
  const summary = useAsync(() => api.tickets.summary(), [])
  const events = useAsync(() => api.tickets.events(), [])
  const reports = useAsync(() => api.tickets.reports(), [])
  const settings = useAsync(() => api.tickets.settings(), [])
  const [editing, setEditing] = useState<AdminTicketEvent | 'new' | null>(null)
  const [managing, setManaging] = useState<AdminTicketEvent | null>(null)
  const reload = () => { events.reload(); summary.reload() }
  const s = summary.data

  return (
    <>
      <PageHeader title="Events & tickets" subtitle="Events and their ticket types, sold in the app and paid from the wallet. Proceeds go to the organiser’s merchant wallet less ETL’s commission. Gate staff scan the tickets’ QR codes in the app." />
      <Card>
        {summary.error ? <ErrorState error={summary.error} onRetry={summary.reload} /> : !s ? <Loading /> : (
          <div className="kpi-grid">
            <Kpi label="Tickets sold (30 days)" value={formatCount(s.ticketsSold30d)} />
            <Kpi label="Ticket sales (30 days)" value={M(s.revenue30d)} />
            <Kpi label="ETL commission (30 days)" value={M(s.commission30d)} />
            <Kpi label="Upcoming events" value={formatCount(s.upcomingEvents)} />
            <Kpi label="Open reports" value={formatCount(s.openReports)} />
          </div>
        )}
      </Card>
      <div style={{ height: 16 }} />
      <Card title="Events" actions={<WriteButton variant="primary" onClick={() => setEditing('new')}>New event</WriteButton>}>
        <ListState loading={events.loading} error={events.error} data={events.data} onRetry={events.reload} isEmpty={(d) => d.length === 0} emptyTitle="No events yet">
          {(d) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Event</th>
                    <th scope="col">When</th>
                    <th scope="col">Organiser</th>
                    <th scope="col" className="num">Sold</th>
                    <th scope="col" className="num">Sales</th>
                    <th scope="col" className="num">Commission</th>
                    <th scope="col" className="num">Checked in</th>
                    <th scope="col"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {d.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <strong>{e.title}</strong>
                        <div className="muted small">{e.mode === 'online' ? 'Online' : e.venue}</div>
                        <span className="row-gap">{statusChip(e)}{e.reports > 0 && <span className="chip chip-warn">{e.reports} report{e.reports === 1 ? '' : 's'}</span>}</span>
                      </td>
                      <td className="small">{when(e.startsAt)}<div className="muted">to {when(e.endsAt)}</div></td>
                      <td className="small">{e.organiser}<div className="muted mono">{e.organiserCode ?? e.organiserUser.msisdn ?? ''}</div></td>
                      <td className="num">{formatCount(e.sales.sold)}<div className="muted small">of {formatCount(e.tiers.reduce((n, x) => n + x.quantity, 0))}</div></td>
                      <td className="num">{M(e.sales.revenue)}</td>
                      <td className="num">{M(e.sales.commission)}</td>
                      <td className="num">{formatCount(e.sales.checkedIn)}{e.sales.refunded > 0 && <div className="muted small">{formatCount(e.sales.refunded)} refunded</div>}</td>
                      <td>
                        <span className="row-gap">
                          <Button size="sm" onClick={() => setManaging(e)}>Tickets & gate</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditing(e)}>Edit</Button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ListState>
      </Card>
      <div style={{ height: 16 }} />
      <div className="grid-2">
        <CheckCard />
        <SettingsCard settings={settings.data} error={settings.error} onRetry={settings.reload} onSaved={(x) => settings.setData(() => x)} />
      </div>
      <div style={{ height: 16 }} />
      <Card title="Reports from customers">
        <ListState loading={reports.loading} error={reports.error} data={reports.data} onRetry={reports.reload} isEmpty={(d) => d.length === 0} emptyTitle="No reports">
          {(d) => (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Event</th><th scope="col">Reason</th><th scope="col">From</th><th scope="col">When</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {d.map((r) => (
                    <tr key={r.id}>
                      <td><strong>{r.event.title}</strong></td>
                      <td>{REASON_LABEL[r.reason]}{r.note && <div className="muted small">{r.note}</div>}</td>
                      <td className="small">{r.by.name}<div className="muted">{r.by.msisdn}</div></td>
                      <td className="small">{when(r.createdAt)}</td>
                      <td>{r.resolved ? <span className="chip chip-neutral">Done</span> : (
                        <WriteButton size="sm" onClick={async () => { await api.tickets.resolveReport(r.id); reports.reload(); summary.reload() }}>Mark done</WriteButton>
                      )}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ListState>
      </Card>
      {editing && (
        <EventEditor event={editing === 'new' ? null : editing} categories={settings.data?.categories ?? []} onClose={() => setEditing(null)}
          onSaved={(e) => { setEditing(null); reload(); if (editing === 'new') setManaging(e) }} />
      )}
      {managing && <ManageDialog event={managing} onClose={() => setManaging(null)} onChanged={(e) => { setManaging(e); reload() }} />}
    </>
  )
}

const blankEvent = (): TicketEventBody => ({
  title: '', categoryId: 'music', mode: 'venue', venue: '', startsAt: '', endsAt: '', description: '', imageUrl: '', organiser: '', published: false,
})

function EventEditor({ event, categories, onClose, onSaved }: {
  event: AdminTicketEvent | null; categories: TicketSettings['categories']; onClose: () => void; onSaved: (e: AdminTicketEvent) => void
}) {
  const { canWrite } = useAuth()
  const toast = useToast()
  const [v, setV] = useState<TicketEventBody>(() => event ? {
    title: event.title, categoryId: event.categoryId, mode: event.mode, venue: event.venue ?? '', startsAt: event.startsAt, endsAt: event.endsAt,
    description: event.description, imageUrl: event.imageUrl ?? '', organiser: event.organiserCode ?? event.organiserUser.msisdn ?? '', published: event.published,
  } : blankEvent())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = <K extends keyof TicketEventBody>(k: K, value: TicketEventBody[K]) => setV((x) => ({ ...x, [k]: value }))

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const saved = event ? await api.tickets.updateEvent(event.id, v) : await api.tickets.createEvent(v)
      toast.success(event ? 'Event saved.' : 'Event created. Now add its ticket types.')
      onSaved(saved)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title={event ? 'Edit event' : 'New event'} onClose={onClose} size="lg" variant="panel"
      footer={<><Button onClick={onClose}>Cancel</Button><WriteButton type="submit" form="event-form" variant="primary" busy={busy}>Save</WriteButton></>}>
      {!canWrite && <ReadOnlyNotice />}
      {v.imageUrl && /^https:\/\//.test(v.imageUrl) && <img className="advert-banner-lg" src={v.imageUrl} alt="" />}
      <form id="event-form" onSubmit={save} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Event</legend>
          <label className="field"><span className="field-label">Title</span><input maxLength={120} value={v.title} onChange={(e) => set('title', e.target.value)} placeholder="LETOFE Lifestyle" /></label>
          <div className="grid-2">
            <label className="field"><span className="field-label">Category</span>
              <select value={v.categoryId} onChange={(e) => set('categoryId', e.target.value)}>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name.en}</option>)}
              </select>
            </label>
            <label className="field"><span className="field-label">Where</span>
              <select value={v.mode} onChange={(e) => set('mode', e.target.value as TicketEventBody['mode'])}>
                <option value="venue">At a venue</option><option value="online">Online</option>
              </select>
            </label>
          </div>
          <label className="field"><span className="field-label">{v.mode === 'online' ? 'Where to join (optional)' : 'Venue'}</span>
            <input maxLength={200} value={v.venue ?? ''} onChange={(e) => set('venue', e.target.value)} placeholder={v.mode === 'online' ? 'The joining link comes with the ticket' : "'Manthabiseng Convention Centre, Maseru"} />
          </label>
          <div className="grid-2">
            <label className="field"><span className="field-label">Starts</span><input type="datetime-local" value={local(v.startsAt)} onChange={(e) => set('startsAt', fromLocal(e.target.value))} /></label>
            <label className="field"><span className="field-label">Ends</span><input type="datetime-local" value={local(v.endsAt)} onChange={(e) => set('endsAt', fromLocal(e.target.value))} /></label>
          </div>
          <label className="field"><span className="field-label">About the event</span><textarea rows={5} maxLength={4000} value={v.description} onChange={(e) => set('description', e.target.value)} /></label>
          <div className="grid-2">
            <label className="field"><span className="field-label">Picture link (https)</span><input maxLength={500} value={v.imageUrl ?? ''} onChange={(e) => set('imageUrl', e.target.value)} placeholder="https://…/poster.jpg" /></label>
            <label className="field"><span className="field-label">Organiser: merchant code or number</span><input maxLength={40} value={v.organiser} onChange={(e) => set('organiser', e.target.value)} placeholder="1001 or +26662888001" /></label>
          </div>
          <p className="muted small field-hint">Ticket money goes to the organiser’s EcoCash merchant wallet, less ETL’s commission.</p>
          <label className="check"><input type="checkbox" checked={v.published} onChange={(e) => set('published', e.target.checked)} /> Show in the app (selling)</label>
          {error && <p className="error-text" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>
  )
}

const blankTier = (): TicketTierBody => ({ name: '', price: 0, quantity: 100, saleStarts: new Date().toISOString(), saleEnds: '' })

function ManageDialog({ event, onClose, onChanged }: { event: AdminTicketEvent; onClose: () => void; onChanged: (e: AdminTicketEvent) => void }) {
  const { canWrite } = useAuth()
  const toast = useToast()
  const [tier, setTier] = useState<{ id: string | null; body: TicketTierBody } | null>(null)
  const [phone, setPhone] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<AdminTicketEvent>, done?: string) => {
    setBusy(true)
    setError(null)
    try {
      onChanged(await fn())
      if (done) toast.success(done)
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    } finally {
      setBusy(false)
    }
  }
  const saveTier = async (e: FormEvent) => {
    e.preventDefault()
    if (!tier) return
    const ok = await run(() => (tier.id ? api.tickets.updateTier(tier.id, tier.body) : api.tickets.addTier(event.id, tier.body)), tier.id ? 'Ticket type saved.' : 'Ticket type added.')
    if (ok) setTier(null)
  }
  const refund = async () => {
    if (note.trim().length < 3) return setError('Say why the event is cancelled (customers see it)')
    if (!window.confirm(`Cancel ${event.title} and refund every valid ticket? This can’t be undone.`)) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.tickets.refund(event.id, note.trim())
      onChanged(r.event)
      toast.success(`Cancelled. ${r.tickets} ticket${r.tickets === 1 ? '' : 's'} refunded, ${M(r.amount)} back to buyers.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const set = <K extends keyof TicketTierBody>(k: K, value: TicketTierBody[K]) => setTier((x) => (x ? { ...x, body: { ...x.body, [k]: value } } : x))

  return (
    <Dialog title={event.title} onClose={onClose} size="lg" variant="panel" footer={<Button onClick={onClose}>Close</Button>}>
      {!canWrite && <ReadOnlyNotice />}
      <p className="small">{when(event.startsAt)} · {event.mode === 'online' ? 'Online' : event.venue} · {statusChip(event)}</p>
      {error && <p className="error-text" role="alert">{error}</p>}

      <h3>Ticket types</h3>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th scope="col">Type</th><th scope="col" className="num">Price</th><th scope="col" className="num">Sold</th><th scope="col">On sale</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {event.tiers.length === 0 && <tr><td colSpan={5} className="muted">No ticket types yet. Add one to start selling.</td></tr>}
            {event.tiers.map((x) => (
              <tr key={x.id}>
                <td><strong>{x.name}</strong><div><span className={`chip ${x.state === 'on_sale' ? 'chip-ok' : x.state === 'sold_out' ? 'chip-danger' : 'chip-neutral'}`}>{STATE_LABEL[x.state]}</span></div></td>
                <td className="num">{M(x.price)}</td>
                <td className="num">{formatCount(x.sold)} / {formatCount(x.quantity)}<div className="muted small">{M(x.sold * x.price)}</div></td>
                <td className="small">{when(x.saleStarts)}<div className="muted">to {when(x.saleEnds)}</div></td>
                <td>
                  <span className="row-gap">
                    <WriteButton size="sm" variant="ghost" onClick={() => setTier({ id: x.id, body: { name: x.name, price: x.price, quantity: x.quantity, saleStarts: x.saleStarts, saleEnds: x.saleEnds } })}>Edit</WriteButton>
                    {x.sold === 0 && <WriteButton size="sm" variant="ghost" onClick={() => run(() => api.tickets.removeTier(x.id), 'Ticket type removed.')}>Remove</WriteButton>}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {event.status === 'active' && !tier && <WriteButton size="sm" onClick={() => setTier({ id: null, body: { ...blankTier(), saleEnds: event.startsAt } })}>Add ticket type</WriteButton>}
      {tier && (
        <form onSubmit={saveTier} noValidate className="card-inset">
          <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
            <legend className="field-label">{tier.id ? 'Edit ticket type' : 'New ticket type'}</legend>
            <div className="grid-2">
              <label className="field"><span className="field-label">Name</span><input maxLength={60} value={tier.body.name} onChange={(e) => set('name', e.target.value)} placeholder="General, VIP, Golden Circle…" /></label>
              <label className="field"><span className="field-label">Price (M)</span><input type="number" min={1} step="0.01" value={tier.body.price || ''} onChange={(e) => set('price', Number(e.target.value))} /></label>
            </div>
            <div className="grid-2">
              <label className="field"><span className="field-label">How many tickets</span><input type="number" min={0} value={tier.body.quantity} onChange={(e) => set('quantity', Math.max(0, Math.round(Number(e.target.value))))} /></label>
              <span />
            </div>
            <div className="grid-2">
              <label className="field"><span className="field-label">Sales open</span><input type="datetime-local" value={local(tier.body.saleStarts)} onChange={(e) => set('saleStarts', fromLocal(e.target.value))} /></label>
              <label className="field"><span className="field-label">Sales close</span><input type="datetime-local" value={local(tier.body.saleEnds)} onChange={(e) => set('saleEnds', fromLocal(e.target.value))} /></label>
            </div>
            <span className="row-gap"><Button onClick={() => setTier(null)}>Cancel</Button><WriteButton type="submit" variant="primary" busy={busy}>Save ticket type</WriteButton></span>
          </fieldset>
        </form>
      )}

      <h3>Gate staff</h3>
      <p className="muted small">People who scan tickets at the door with their EcoCash Super App. Each ticket is let in once.</p>
      <ul className="plain-list">
        {event.gateStaff.length === 0 && <li className="muted small">Nobody yet.</li>}
        {event.gateStaff.map((u) => (
          <li key={u.id} className="row-gap">
            <span>{u.name} <span className="muted small">{u.msisdn}</span></span>
            <WriteButton size="sm" variant="ghost" onClick={() => run(() => api.tickets.removeStaff(event.id, u.id), 'Removed from the gate team.')}>Remove</WriteButton>
          </li>
        ))}
      </ul>
      <form className="row-gap" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.tickets.addStaff(event.id, phone), 'Added to the gate team.')) setPhone('') }}>
        <input aria-label="Phone number" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+266 6xxx xxxx" disabled={!canWrite || busy} />
        <WriteButton type="submit" size="sm" busy={busy} disabled={phone.trim().length < 8}>Add</WriteButton>
      </form>

      {event.status === 'active' && (
        <>
          <h3>Cancel and refund</h3>
          <p className="muted small">Cancels the event and gives every valid ticket’s money back: the organiser’s part from their wallet and ETL’s commission from ETL. Used tickets aren’t refunded. Buyers get a notification with your reason.</p>
          <div className="row-gap">
            <input aria-label="Reason" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason customers will see" maxLength={300} disabled={!canWrite || busy} style={{ flex: 1 }} />
            <WriteButton variant="danger" size="sm" busy={busy} onClick={refund}>Cancel event and refund</WriteButton>
          </div>
        </>
      )}
    </Dialog>
  )
}

function CheckCard() {
  const { canWrite } = useAuth()
  const [code, setCode] = useState('')
  const [r, setR] = useState<TicketCheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const go = async (checkIn: boolean) => {
    setError(null)
    try { setR(await api.tickets.check(code, checkIn)) } catch (err) { setError(errorMessage(err)) }
  }
  return (
    <Card title="Check a ticket">
      <p className="muted small">Type the code on a ticket (TK-…) to see whether it is valid. Check in lets the person in, like scanning it at the gate.</p>
      <div className="row-gap">
        <input aria-label="Ticket code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="TK-XXXXXXXX" className="mono" />
        <Button size="sm" onClick={() => go(false)} disabled={code.trim().length < 4}>Look up</Button>
        {canWrite && <Button size="sm" variant="primary" onClick={() => go(true)} disabled={code.trim().length < 4}>Check in</Button>}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      {r && (
        <div style={{ marginTop: 12 }}>
          <span className={`chip ${r.result === 'valid' ? 'chip-ok' : r.result === 'used' ? 'chip-warn' : 'chip-danger'}`}>{RESULT_LABEL[r.result]}</span>
          {'ticket' in r && (
            <p className="small">
              <strong>{r.ticket.event.title}</strong> · {r.ticket.tier} · {M(r.ticket.price)}<br />
              {r.ticket.holder} · order {r.ticket.orderReference} · {r.ticket.status === 'used' && r.ticket.usedAt ? `checked in ${when(r.ticket.usedAt)}` : r.ticket.status}
            </p>
          )}
        </div>
      )}
    </Card>
  )
}

function SettingsCard({ settings, error, onRetry, onSaved }: { settings: TicketSettings | null | undefined; error: unknown; onRetry: () => void; onSaved: (s: TicketSettings) => void }) {
  const { canWrite } = useAuth()
  const toast = useToast()
  const [v, setV] = useState<TicketSettings | null>(settings ?? null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => { if (settings) setV(settings) }, [settings])
  if (error) return <Card title="Settings"><ErrorState error={error} onRetry={onRetry} /></Card>
  if (!v) return <Card title="Settings"><Loading /></Card>
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      onSaved(await api.tickets.saveSettings(v))
      toast.success('Settings saved.')
    } catch (x) {
      setErr(errorMessage(x))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Settings">
      <form onSubmit={save} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Ticket settings</legend>
          <label className="check"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Ticket sales on in the app</label>
          <div className="grid-2">
            <label className="field"><span className="field-label">ETL commission (%)</span><input type="number" min={0} max={50} step="0.5" value={v.commissionPercent} onChange={(e) => setV({ ...v, commissionPercent: Number(e.target.value) })} /></label>
            <label className="field"><span className="field-label">Booking fee per order (M)</span><input type="number" min={0} step="0.5" value={v.feePerOrder} onChange={(e) => setV({ ...v, feePerOrder: Number(e.target.value) })} /></label>
          </div>
          <label className="field"><span className="field-label">Most tickets in one order</span><input type="number" min={1} max={50} value={v.maxPerOrder} onChange={(e) => setV({ ...v, maxPerOrder: Math.round(Number(e.target.value)) })} /></label>
          <p className="muted small field-hint">Commission and fee are placeholders until ETL confirms them. Categories: {v.categories.map((c) => c.name.en).join(', ')}.</p>
          {err && <p className="error-text" role="alert">{err}</p>}
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </fieldset>
      </form>
    </Card>
  )
}
