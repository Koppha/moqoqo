import { useEffect, useState, type FormEvent } from 'react'
import type {
  AdminRideAlert, AdminRideDriver, AdminRideDriverItem, RideBusyRule, RideDriverItemDef, RideDriverItemType, RideDriverStatus, RidePayMethod, RidePaymentStatus, RidePayRequestStatus, RidePopularPlace, RideReportReason, RideSettings,
  RideStatus, RideType, RideTypeSettings,
} from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'
import { openDocument } from './EcoSure'

// Rides: ride types with upfront prices (or the passenger's own offer), payment at the end of the trip (EcoCash wallet
// or cash to the driver), SOS and trip-watch alerts, passengers who owe for a trip, drivers' cash commission, and every
// rule. Placeholders until ETL confirms; the BRS says 15% commission in §4 and 5% in §5–7. Every change is audited.

const TRIP: Record<RideStatus, { label: string; chip: string }> = {
  awaiting_payer: { label: 'Waiting for the payer', chip: 'chip-neutral' },
  scheduled: { label: 'Booked for later', chip: 'chip-neutral' },
  requested: { label: 'Finding a driver', chip: 'chip-neutral' },
  accepted: { label: 'Driver on the way', chip: 'chip-neutral' },
  arrived: { label: 'Driver arrived', chip: 'chip-neutral' },
  in_trip: { label: 'In trip', chip: 'chip-neutral' },
  completed: { label: 'Complete', chip: 'chip-ok' },
  cancelled: { label: 'Cancelled', chip: 'chip-cancelled' },
  expired: { label: 'No driver', chip: 'chip-cancelled' },
}
const DRIVER: Record<RideDriverStatus, { label: string; chip: string }> = {
  pending: { label: 'To check', chip: 'chip-neutral' },
  approved: { label: 'Approved', chip: 'chip-ok' },
  rejected: { label: 'Rejected', chip: 'chip-cancelled' },
  suspended: { label: 'Suspended', chip: 'chip-suspended' },
}
const REASON: Record<RideReportReason, string> = {
  unsafe_driving: 'Unsafe driving', harassment: 'Abuse or harassment', asked_for_cash: 'Asked for cash', overcharging: 'Asked for more money',
  no_show: 'Didn’t show up', lost_item: 'Lost item', other: 'Something else',
}
const PAY: Record<RidePayMethod, string> = { wallet_auto: 'Wallet (automatic)', wallet_pin: 'Wallet (PIN at end)', cash: 'Cash', payer: 'Someone else pays' }
const PAYER: Record<RidePayRequestStatus, string> = {
  asked: 'waiting for them', approved: 'approved', declined: 'said no', expired: 'didn’t answer', paid: 'paid', short: 'was short (passenger owes)', cancelled: 'cancelled',
}
const PAYMENT: Record<RidePaymentStatus, string> = {
  none: '', pending: 'Taking payment', paid: 'Paid', awaiting_pin: 'Waiting for PIN', cash: 'Paid in cash', debt: 'Passenger owes', refunded: 'Refunded',
}
const TYPE_NAME: Record<RideType, string> = { express: 'Express', comfort: 'Comfort', xl: 'XL', women: 'Women drivers' }
const ALERT: Record<AdminRideAlert['kind'], { label: string; chip: string }> = {
  sos: { label: 'SOS', chip: 'chip-cancelled' },
  deviation: { label: 'Off route', chip: 'chip-suspended' },
  long_stop: { label: 'Long stop', chip: 'chip-suspended' },
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="kpi-foot muted">{hint}</div>}
    </div>
  )
}

function SummaryCard() {
  const s = useAsync(() => api.rides.summary(), [])
  return (
    <Card title="Overview">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <>
            <div className="kpi-grid">
              <Kpi label="Trips today" value={formatCount(d.tripsToday)} hint={`${formatCount(d.tripsWeek)} this week · ${formatCount(d.tripsMonth)} this month`} />
              <Kpi label="Fares this month" value={formatMoney(d.fareMonth)} hint="Completed trips" />
              <Kpi label="ETL commission" value={formatMoney(d.commissionMonth)} hint="This month" />
              <Kpi label="Drivers online" value={formatCount(d.onlineDrivers)} hint={`${formatCount(d.approvedDrivers)} approved · ${formatCount(d.pendingDrivers)} to check`} />
              <Kpi label="Now" value={`${formatCount(d.openRequests)} waiting`} hint={`${formatCount(d.activeTrips)} in progress · ${formatCount(d.scheduled)} booked`} />
              <Kpi label="Open alerts" value={formatCount(d.openAlerts)} hint={`${formatCount(d.openReports)} open reports`} />
              <Kpi label="Passengers owe" value={formatMoney(d.owedByPassengers)} hint={`${formatCount(d.openDebts)} unpaid trips`} />
              <Kpi label="Drivers owe" value={formatMoney(d.commissionOwedByDrivers)} hint="Cash trips and cash food orders" />
            </div>
            {d.topRoutes.length > 0 && (
              <>
                <h3 className="panel-subtitle">Top routes (last 90 days)</h3>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th scope="col">From</th><th scope="col">To</th><th scope="col" className="num">Trips</th><th scope="col" className="num">Fares</th></tr></thead>
                    <tbody>
                      {d.topRoutes.map((r) => (
                        <tr key={`${r.from}→${r.to}`}><td>{r.from}</td><td>{r.to}</td><td className="num">{formatCount(r.trips)}</td><td className="num">{formatMoney(r.fares)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </ListState>
    </Card>
  )
}

/** SOS presses and trip-watch alerts: call the passenger (and the driver), then close with what was done. */
function AlertsCard() {
  const toast = useToast()
  const [status, setStatus] = useState<'open' | 'closed' | ''>('open')
  const list = useAsync(() => api.rides.alerts(status || undefined), [status])
  const [notes, setNotes] = useState<Record<string, string>>({})
  const close = async (id: string) => {
    try {
      await api.rides.closeAlert(id, (notes[id] ?? '').trim())
      toast.success('Alert closed.')
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Safety alerts">
      <p className="muted small">SOS presses come first. Call the passenger straight away; if you can’t reach them, call the driver and the police (123).</p>
      <div className="filters">
        <FilterChip id="ride-alert-status" label="Status" value={status}
          options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]} onChange={(v) => setStatus(v as 'open' | 'closed' | '')} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No alerts">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">When</th><th scope="col">Alert</th><th scope="col">Passenger</th><th scope="col">Driver</th><th scope="col">Where</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((a) => (
                  <tr key={a.id}>
                    <td className="small">{formatMaseru(a.createdAt)}<div className="mono">{a.rideReference}</div></td>
                    <td><span className={`chip ${ALERT[a.kind].chip}`}>{ALERT[a.kind].label}</span>{a.role ? <div className="muted small">By the {a.role}</div> : null}<div className="muted small">{TRIP[a.rideStatus].label}</div></td>
                    <td>{a.passengerName}<div className="small">{formatMsisdn(a.passengerMsisdn)}</div></td>
                    <td>{a.driverName ?? '–'}{a.driverMsisdn ? <div className="small">{formatMsisdn(a.driverMsisdn)}</div> : null}{a.plate ? <div className="mono small">{a.plate}</div> : null}</td>
                    <td>{a.position ? <a href={`https://www.openstreetmap.org/?mlat=${a.position.lat}&mlon=${a.position.lng}#map=16/${a.position.lat}/${a.position.lng}`} target="_blank" rel="noreferrer">Map</a> : '–'}</td>
                    <td>
                      {a.status === 'open' ? (
                        <div style={{ display: 'grid', gap: 6, minWidth: 200 }}>
                          <input aria-label={`What was done for ${a.rideReference}`} placeholder="What was done" value={notes[a.id] ?? ''} onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} />
                          <WriteButton size="sm" disabled={(notes[a.id] ?? '').trim().length < 3} onClick={() => close(a.id)}>Close</WriteButton>
                        </div>
                      ) : <><span className="chip chip-ok">Closed</span>{a.resolution ? <div className="muted small">{a.resolution}</div> : null}</>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

/** Approve (for ride types), reject, suspend or reactivate a driver. Rejecting or suspending needs a reason. */
function Decide({ d, onDone }: { d: AdminRideDriver; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [types, setTypes] = useState<RideType[]>(d.status === 'approved' ? d.types : d.wantedTypes)
  const [busy, setBusy] = useState(false)
  const go = async (status: 'approved' | 'rejected' | 'suspended') => {
    setBusy(true)
    try {
      await api.rides.decide(d.userId, { status, note: note.trim() || undefined, types: status === 'approved' ? types : undefined })
      toast.success(`${d.name}: ${status === 'approved' ? `approved for ${types.map((x) => TYPE_NAME[x]).join(', ')}` : DRIVER[status].label.toLowerCase()}.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const toggle = (x: RideType) => setTypes(types.includes(x) ? types.filter((y) => y !== x) : [...types, x])
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 240 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} role="group" aria-label={`Ride types for ${d.name}`}>
        {(Object.keys(TYPE_NAME) as RideType[]).map((x) => (
          <label key={x} className="small" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={types.includes(x)} onChange={() => toggle(x)} disabled={x === 'women' && d.gender !== 'female'} />
            {TYPE_NAME[x]}
          </label>
        ))}
      </div>
      <input aria-label={`Reason for ${d.name}`} placeholder="Reason (needed to reject or suspend)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <WriteButton size="sm" busy={busy} disabled={d.age < 21 || !types.length} onClick={() => go('approved')}>
          {d.status === 'approved' ? 'Save types' : d.status === 'suspended' ? 'Reactivate' : 'Approve'}
        </WriteButton>
        {d.status === 'pending' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('rejected')}>Reject</WriteButton>}
        {d.status === 'approved' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('suspended')}>Suspend</WriteButton>}
      </div>
    </div>
  )
}

const ITEM_STATUS: Record<AdminRideDriverItem['status'], { label: string; chip: string }> = {
  submitted: { label: 'To check', chip: 'chip-neutral' },
  approved: { label: 'OK', chip: 'chip-ok' },
  rejected: { label: 'Sent back', chip: 'chip-cancelled' },
  missing: { label: 'Missing', chip: 'chip-suspended' },
}

/** Everything the driver gave, as the portal's list asks for it: open photos, and send one item back with a reason. */
function DriverItems({ d, onDone }: { d: AdminRideDriver; onDone: () => void }) {
  const toast = useToast()
  const [rejecting, setRejecting] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const open = (key: string) => openDocument(() => api.rides.itemFile(d.userId, key)).catch((e) => toast.error(errorMessage(e)))
  const reject = async (it: AdminRideDriverItem) => {
    setBusy(true)
    try {
      await api.rides.rejectItem(d.userId, it.key, reason.trim())
      toast.success(`${it.label} sent back to ${d.name}. They’ll replace just that.`)
      setRejecting(null)
      setReason('')
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ul className="small" style={{ listStyle: 'none', padding: 0, margin: '4px 0 0', display: 'grid', gap: 4, minWidth: 260 }}>
      {d.items.map((it) => (
        <li key={it.key}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className={`chip ${ITEM_STATUS[it.status].chip}`}>{ITEM_STATUS[it.status].label}</span>
            <span>{it.label}{it.required ? '' : ' (optional)'}</span>
            {it.value ? <span className="mono">{it.value}</span> : null}
            {it.hasFile && <Button size="sm" onClick={() => open(it.key)}>View</Button>}
            {it.status !== 'missing' && it.status !== 'rejected' && (
              <Button size="sm" variant="danger" onClick={() => { setRejecting(rejecting === it.key ? null : it.key); setReason('') }}>Send back</Button>
            )}
          </div>
          {it.expiresOn ? <div className={it.expired ? 'text-danger' : 'muted'}>Expires {it.expiresOn}{it.expired ? ' (expired)' : ''}</div> : null}
          {it.note ? <div className="muted">{it.note}</div> : null}
          {rejecting === it.key && (
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <input aria-label={`Why ${it.label} is sent back`} placeholder="What’s wrong (the driver sees this)" value={reason} onChange={(e) => setReason(e.target.value)} />
              <WriteButton size="sm" variant="danger" busy={busy} disabled={reason.trim().length < 3} onClick={() => reject(it)}>Send back</WriteButton>
            </div>
          )}
        </li>
      ))}
    </ul>
  )
}

function DriversCard() {
  const toast = useToast()
  const [status, setStatus] = useState<RideDriverStatus | ''>('pending')
  const list = useAsync(() => api.rides.drivers(status || undefined), [status])
  const counts = list.data?.counts ?? {}
  const view = (d: AdminRideDriver, which: 'licence' | 'disc') => openDocument(() => api.rides.file(d.userId, which)).catch((e) => toast.error(errorMessage(e)))
  return (
    <Card title="Drivers">
      <p className="muted small">Approve each driver for the ride types their car fits: XL needs 6+ seats, Comfort a newer car (year set below), Women drivers only women.</p>
      <div className="filters">
        <FilterChip id="ride-driver-status" label="Status" value={status}
          options={(Object.keys(DRIVER) as RideDriverStatus[]).map((k) => ({ value: k, label: DRIVER[k].label, count: counts[k] ?? 0 }))}
          onChange={(v) => setStatus(v as RideDriverStatus | '')} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No drivers here">
        {(data) => (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th scope="col">Driver</th><th scope="col">Vehicle</th><th scope="col">Documents</th><th scope="col">Rating / cash owed</th><th scope="col">Status</th><th scope="col" /></tr>
              </thead>
              <tbody>
                {data.items.map((d) => (
                  <tr key={d.userId}>
                    <td>
                      {d.name}<div className="muted small">{formatMsisdn(d.msisdn)}</div>
                      <div className={`small ${d.age < 21 ? 'text-danger' : 'muted'}`}>Born {d.dateOfBirth} · {d.age} years{d.age < 21 ? ' (under 21)' : ''}</div>
                      <div className="muted small">{d.gender === 'female' ? 'Woman' : d.gender === 'male' ? 'Man' : 'Gender not given'}</div>
                    </td>
                    <td>
                      {d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} ({d.vehicle.year})<div className="mono small">{d.vehicle.plate}</div>
                      <div className="muted small">{d.seats} seats · asked for {d.wantedTypes.map((x) => TYPE_NAME[x]).join(', ') || '–'}</div>
                    </td>
                    <td>
                      <div className="small">Licence {d.licenceNumber}</div>
                      {d.items.length ? <DriverItems d={d} onDone={list.reload} /> : (
                        <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                          {d.hasLicencePhoto && <Button size="sm" onClick={() => view(d, 'licence')}>Licence</Button>}
                          {d.hasDiscPhoto && <Button size="sm" onClick={() => view(d, 'disc')}>Disc</Button>}
                        </div>
                      )}
                    </td>
                    <td>
                      {d.rating != null ? `★ ${d.rating.toFixed(1)}` : '–'}<div className="muted small">{formatCount(d.trips)} trips</div>
                      {d.commissionOwed > 0 ? <div className="small text-danger">Owes {formatMoney(d.commissionOwed)}</div> : null}
                    </td>
                    <td>
                      <span className={`chip ${DRIVER[d.status].chip}`}>{DRIVER[d.status].label}</span>
                      {d.status === 'approved' && <div className="small">{d.types.map((x) => TYPE_NAME[x]).join(', ')}</div>}
                      {d.online ? <div className="small">● Online</div> : null}
                      {d.note ? <div className="muted small">{d.note}</div> : null}
                    </td>
                    <td><Decide key={`${d.userId}-${d.status}-${d.types.join()}`} d={d} onDone={list.reload} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

function TripsCard() {
  const toast = useToast()
  const [status, setStatus] = useState<RideStatus | 'live' | ''>('live')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.rides.trips({ status, page }), [status, page])
  const counts = list.data?.counts ?? {}
  const live = (['requested', 'accepted', 'arrived', 'in_trip'] as const).reduce((n, k) => n + (counts[k] ?? 0), 0)
  const cancel = async (id: string, ref: string) => {
    const reason = window.prompt(`Cancel ${ref}? Nothing has been paid yet. Reason (sent to passenger and driver):`)
    if (!reason || reason.trim().length < 3) return
    try {
      await api.rides.cancelTrip(id, reason.trim())
      toast.success(`${ref} cancelled.`)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  const refund = async (id: string, ref: string, left: number) => {
    const amount = Number(window.prompt(`Refund how much of ${ref} to the passenger? (up to ${formatMoney(left)}; EcoCash pays it, the driver keeps their share)`, String(left)))
    if (!amount || amount <= 0) return
    const reason = window.prompt('Reason (sent to the passenger):')
    if (!reason || reason.trim().length < 3) return
    try {
      await api.rides.refundTrip(id, amount, reason.trim())
      toast.success(`${formatMoney(amount)} refunded for ${ref}.`)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Trips">
      <div className="filters">
        <FilterChip id="ride-trip-status" label="Status" value={status}
          options={[{ value: 'live', label: 'Live now', count: live }, ...(Object.keys(TRIP) as RideStatus[]).map((k) => ({ value: k, label: TRIP[k].label, count: counts[k] ?? 0 }))]}
          onChange={(v) => { setStatus(v as RideStatus | 'live' | ''); setPage(1) }} allLabel="All" />
        <Button size="sm" onClick={list.reload}>Refresh</Button>
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No trips here">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Trip</th><th scope="col">Route</th><th scope="col">Passenger / driver</th><th scope="col" className="num">Total</th><th scope="col" className="num">Commission</th><th scope="col">Payment</th><th scope="col">Status</th></tr>
                </thead>
                <tbody>
                  {d.items.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div className="mono">{r.reference}</div>
                        <div className="muted small">{TYPE_NAME[r.rideType]} · {r.pricing === 'fixed' ? 'upfront price' : 'own offer'}</div>
                        <div className="muted small">{formatMaseru(r.scheduledFor ?? r.createdAt)}{r.scheduledFor ? ' (booked)' : ''}{r.night ? ' · night' : ''}</div>
                      </td>
                      <td>{r.pickup.name} → {r.drop.name}<div className="muted small">{r.distanceKm} km</div></td>
                      <td>
                        {r.passengerName}{r.riderName ? <div className="muted small">For {r.riderName}</div> : null}
                        <div className="muted small">{r.driverName ?? '–'}</div>
                        {r.payerName ? <div className="small">Paid by {r.payerName}{r.payerStatus ? ` · ${PAYER[r.payerStatus]}` : ''}{r.payerPaid ? ` · ${formatMoney(r.payerPaid)}` : ''}</div> : null}
                      </td>
                      <td className="num">{formatMoney(r.total)}{r.tip > 0 ? <div className="muted small">+ {formatMoney(r.tip)} tip</div> : null}{r.refunded > 0 ? <div className="muted small">− {formatMoney(r.refunded)} refunded</div> : null}</td>
                      <td className="num">{formatMoney(r.commission)}</td>
                      <td className="small">{PAY[r.payMethod]}{PAYMENT[r.paymentStatus] ? <div className={r.paymentStatus === 'debt' ? 'text-danger' : 'muted'}>{PAYMENT[r.paymentStatus]}</div> : null}</td>
                      <td>
                        <span className={`chip ${TRIP[r.status].chip}`}>{TRIP[r.status].label}</span>
                        {r.cancelledBy ? <div className="muted small">By {r.cancelledBy}{r.cancelReason ? `: ${r.cancelReason}` : ''}</div> : null}
                        {r.driverStars ? <div className="small">Driver ★ {r.driverStars}</div> : null}
                        {r.passengerStars ? <div className="small">Passenger ★ {r.passengerStars}</div> : null}
                        {['awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived', 'in_trip'].includes(r.status) && (
                          <WriteButton size="sm" variant="danger" onClick={() => cancel(r.id, r.reference)}>Cancel</WriteButton>
                        )}
                        {r.status === 'completed' && r.paymentStatus !== 'debt' && r.total - r.refunded > 0 && (
                          <WriteButton size="sm" onClick={() => refund(r.id, r.reference, Math.round((r.total - r.refunded) * 100) / 100)}>Refund</WriteButton>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={d.page} pageSize={d.pageSize} total={d.total} onPage={setPage} />
          </>
        )}
      </ListState>
    </Card>
  )
}

/** Passengers who couldn't pay at the end (short of money, or no PIN in time): the driver was paid; they can't book until it's paid. */
function DebtsCard() {
  const toast = useToast()
  const [status, setStatus] = useState<'open' | 'paid' | 'waived' | ''>('open')
  const list = useAsync(() => api.rides.debts(status || undefined), [status])
  const waive = async (id: string, ref: string) => {
    const note = window.prompt(`Clear what the passenger owes for ${ref}? Reason:`)
    if (!note || note.trim().length < 3) return
    try {
      await api.rides.waiveDebt(id, note.trim())
      toast.success(`Cleared for ${ref}.`)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Passengers who owe">
      <p className="muted small">They get a reminder after a day and can’t book again until they pay in the app. Taking it automatically from their next top-up isn’t built yet.</p>
      <div className="filters">
        <FilterChip id="ride-debt-status" label="Status" value={status}
          options={[{ value: 'open', label: 'Owed' }, { value: 'paid', label: 'Paid' }, { value: 'waived', label: 'Cleared' }]} onChange={(v) => setStatus(v as 'open' | 'paid' | 'waived' | '')} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="Nobody owes anything">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">When</th><th scope="col">Trip</th><th scope="col">Passenger</th><th scope="col" className="num">Amount</th><th scope="col">Why</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((x) => (
                  <tr key={x.id}>
                    <td className="small">{formatMaseru(x.createdAt)}</td>
                    <td className="mono">{x.rideReference}</td>
                    <td>{x.userName}<div className="small">{formatMsisdn(x.msisdn)}</div></td>
                    <td className="num">{formatMoney(x.amount)}</td>
                    <td className="small">{x.reason}{x.note ? <div className="muted">{x.note}</div> : null}</td>
                    <td>{x.status === 'open' ? <WriteButton size="sm" onClick={() => waive(x.id, x.rideReference)}>Clear</WriteButton> : <span className="chip chip-ok">{x.status === 'paid' ? 'Paid' : 'Cleared'}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

function ReportsCard() {
  const toast = useToast()
  const [status, setStatus] = useState<'open' | 'closed' | ''>('open')
  const list = useAsync(() => api.rides.reports(status || undefined), [status])
  const [notes, setNotes] = useState<Record<string, string>>({})
  const close = async (id: string) => {
    try {
      await api.rides.closeReport(id, (notes[id] ?? '').trim())
      toast.success('Report closed.')
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Complaints and lost items">
      <p className="muted small">Passengers and drivers report problems here. Refund from Trips if needed. Repeated reports or low ratings can lead to suspension.</p>
      <div className="filters">
        <FilterChip id="ride-report-status" label="Status" value={status}
          options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]} onChange={(v) => setStatus(v as 'open' | 'closed' | '')} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No reports">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">When</th><th scope="col">Trip</th><th scope="col">From</th><th scope="col">What happened</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((x) => (
                  <tr key={x.id}>
                    <td className="small">{formatMaseru(x.createdAt)}</td>
                    <td className="mono">{x.rideReference}</td>
                    <td>{x.reporterName}<div className="muted small">{x.reporterRole}</div></td>
                    <td><strong>{REASON[x.reason]}</strong>{x.detail ? <div className="small">“{x.detail}”</div> : null}{x.resolution ? <div className="muted small">{x.resolution}</div> : null}</td>
                    <td>
                      {x.status === 'open' ? (
                        <div style={{ display: 'grid', gap: 6, minWidth: 200 }}>
                          <input aria-label={`Resolution for ${x.rideReference}`} placeholder="What was done" value={notes[x.id] ?? ''} onChange={(e) => setNotes({ ...notes, [x.id]: e.target.value })} />
                          <WriteButton size="sm" disabled={(notes[x.id] ?? '').trim().length < 3} onClick={() => close(x.id)}>Close</WriteButton>
                        </div>
                      ) : <span className="chip chip-ok">Closed</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

const ITEM_TYPE: Record<RideDriverItemType, string> = { photo: 'Photo', document: 'Document (photo or PDF)', text: 'Text', number: 'Number', date: 'Date', select: 'Pick from a list' }

/** The list of driver requirements: each row is one item the app asks for. */
function DriverItemsEditor({ items, onChange }: { items: RideDriverItemDef[]; onChange: (items: RideDriverItemDef[]) => void }) {
  const set = (i: number, d: RideDriverItemDef) => onChange(items.map((x, j) => (j === i ? d : x)))
  const move = (i: number, by: number) => {
    const j = i + by
    if (j < 0 || j >= items.length) return
    const next = [...items]
    ;[next[i], next[j]] = [next[j], next[i]]
    onChange(next)
  }
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th scope="col">Item</th><th scope="col">Kind</th><th scope="col">Required</th><th scope="col">Expiry date</th><th scope="col">Only for</th><th scope="col">Help shown to the driver</th><th scope="col" /></tr>
          </thead>
          <tbody>
            {items.map((d, i) => {
              const fixed = d.key === 'car_front'
              return (
                <tr key={i}>
                  <td style={{ minWidth: 200 }}>
                    <input aria-label="Item key" className="mono small" value={d.key} disabled={fixed}
                      onChange={(e) => set(i, { ...d, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
                    <input aria-label={`${d.key} label (English)`} placeholder="English" value={d.label.en} onChange={(e) => set(i, { ...d, label: { ...d.label, en: e.target.value } })} />
                    <input aria-label={`${d.key} label (Sesotho)`} placeholder="Sesotho" value={d.label.st} onChange={(e) => set(i, { ...d, label: { ...d.label, st: e.target.value } })} />
                  </td>
                  <td>
                    <select aria-label={`${d.key} kind`} value={d.type} disabled={fixed}
                      onChange={(e) => { const type = e.target.value as RideDriverItemType; set(i, { ...d, type, options: type === 'select' ? d.options ?? ['Option 1'] : undefined, expires: type === 'document' || type === 'photo' ? d.expires : false }) }}>
                      {(Object.keys(ITEM_TYPE) as RideDriverItemType[]).map((k) => <option key={k} value={k}>{ITEM_TYPE[k]}</option>)}
                    </select>
                    {d.type === 'select' && (
                      <input aria-label={`${d.key} choices`} className="small" placeholder="Choices, comma separated" value={(d.options ?? []).join(', ')}
                        onChange={(e) => set(i, { ...d, options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
                    )}
                  </td>
                  <td><input type="checkbox" aria-label={`${d.key} required`} checked={d.required} disabled={fixed} onChange={(e) => set(i, { ...d, required: e.target.checked })} /></td>
                  <td><input type="checkbox" aria-label={`${d.key} has an expiry date`} checked={d.expires} disabled={d.type !== 'document' && d.type !== 'photo'} onChange={(e) => set(i, { ...d, expires: e.target.checked })} /></td>
                  <td>
                    <div style={{ display: 'grid', gap: 2 }} role="group" aria-label={`${d.key} ride types`}>
                      {(Object.keys(TYPE_NAME) as RideType[]).map((x) => (
                        <label key={x} className="small" style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                          <input type="checkbox" checked={d.types.includes(x)} disabled={fixed}
                            onChange={(e) => set(i, { ...d, types: e.target.checked ? [...d.types, x] : d.types.filter((y) => y !== x) })} />{TYPE_NAME[x]}
                        </label>
                      ))}
                      <span className="muted small">{d.types.length ? '' : 'Everyone'}</span>
                    </div>
                  </td>
                  <td style={{ minWidth: 180 }}>
                    <input aria-label={`${d.key} help (English)`} className="small" placeholder="English" value={d.help?.en ?? ''}
                      onChange={(e) => set(i, { ...d, help: { en: e.target.value, st: d.help?.st ?? '' } })} />
                    <input aria-label={`${d.key} help (Sesotho)`} className="small" placeholder="Sesotho" value={d.help?.st ?? ''}
                      onChange={(e) => set(i, { ...d, help: { en: d.help?.en ?? '', st: e.target.value } })} />
                    {d.requiredSince ? <div className="muted small">Required since {formatMaseru(d.requiredSince)}</div> : null}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      <Button size="sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${d.key} up`}>↑</Button>
                      <Button size="sm" onClick={() => move(i, 1)} disabled={i === items.length - 1} aria-label={`Move ${d.key} down`}>↓</Button>
                      {!fixed && <Button size="sm" variant="danger" onClick={() => onChange(items.filter((_, j) => j !== i))}>Remove</Button>}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <Button size="sm" onClick={() => onChange([...items, { key: `item_${items.length + 1}`, label: { en: 'New item', st: 'Ntho e ncha' }, type: 'document', required: false, types: [], expires: false }])}>
        Add item
      </Button>
    </>
  )
}

function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.rides.settings(), [])
  const [v, setV] = useState<RideSettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const num = (k: keyof RideSettings) => (e: { target: { value: string } }) => setV({ ...v, [k]: Number(e.target.value) })
  const onOff = (k: 'enabled' | 'offerFareEnabled' | 'busyEnabled' | 'payerEnabled') => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value === 'on' })
  const setPlace = (i: number, p: RidePopularPlace) => setV({ ...v, places: v.places.map((x, j) => (j === i ? p : x)) })
  const setType = (i: number, t: RideTypeSettings) => setV({ ...v, types: v.types.map((x, j) => (j === i ? t : x)) })
  const setRule = (i: number, r: RideBusyRule) => setV({ ...v, busyRules: v.busyRules.map((x, j) => (j === i ? r : x)) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.rides.saveSettings(v))
      toast.success('Rides settings saved.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const sel = (value: boolean, onChange: (e: { target: { value: string } }) => void) => (p: object) => (
    <select {...p} value={value ? 'on' : 'off'} onChange={onChange}><option value="on">On</option><option value="off">Off</option></select>
  )
  return (
    <Card title="Settings">
      <p className="muted small">Placeholders until ETL confirms. The BRS gives 15% commission in §4 and 5% in §5–7; 5% is set. Every save is in the audit log.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Rides in the app">{sel(v.enabled, onOff('enabled'))}</Field>
          <Field label="ETL commission (%)" hint="On each completed fare (not tips or cancellation fees).">
            {(p) => <input {...p} type="number" min={0} max={50} step={0.5} value={v.commissionPercent} onChange={num('commissionPercent')} />}
          </Field>
          <Field label="Minimum fare by day (M)" hint="On top of each type’s own minimum.">{(p) => <input {...p} type="number" min={1} value={v.dayMinFare} onChange={num('dayMinFare')} />}</Field>
          <Field label="Minimum fare at night (M)">{(p) => <input {...p} type="number" min={1} value={v.nightMinFare} onChange={num('nightMinFare')} />}</Field>
          <Field label="Night starts (hour, Lesotho time)" hint="21 = 21:00">{(p) => <input {...p} type="number" min={0} max={23} value={v.nightStartHour} onChange={num('nightStartHour')} />}</Field>
          <Field label="Night ends (hour)" hint="6 = day rates from 06:00">{(p) => <input {...p} type="number" min={0} max={23} value={v.nightEndHour} onChange={num('nightEndHour')} />}</Field>
          <Field label="Passengers may offer their own fare">{sel(v.offerFareEnabled, onOff('offerFareEnabled'))}</Field>
        </div>

        <h3 className="panel-subtitle">Ride types and upfront prices</h3>
        <p className="muted small">Price = (base + per km + per minute) × busy-time multiplier, rounded up to whole Maloti, never below the minimum.</p>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Type</th><th scope="col">On</th><th scope="col">Base (M)</th><th scope="col">Per km</th><th scope="col">Per minute</th><th scope="col">Minimum (M)</th><th scope="col">Seats</th><th scope="col">Car from year</th></tr></thead>
            <tbody>
              {v.types.map((t, i) => (
                <tr key={t.id}>
                  <td>
                    <input aria-label={`${t.id} name`} value={t.name} onChange={(e) => setType(i, { ...t, name: e.target.value })} />
                    <input aria-label={`${t.id} description`} className="small" value={t.description} onChange={(e) => setType(i, { ...t, description: e.target.value })} />
                  </td>
                  <td><input type="checkbox" aria-label={`${t.name} on`} checked={t.enabled} onChange={(e) => setType(i, { ...t, enabled: e.target.checked })} /></td>
                  <td><input aria-label={`${t.name} base`} type="number" min={0} step={0.5} value={t.base} onChange={(e) => setType(i, { ...t, base: Number(e.target.value) })} /></td>
                  <td><input aria-label={`${t.name} per km`} type="number" min={0} step={0.5} value={t.perKm} onChange={(e) => setType(i, { ...t, perKm: Number(e.target.value) })} /></td>
                  <td><input aria-label={`${t.name} per minute`} type="number" min={0} step={0.1} value={t.perMinute} onChange={(e) => setType(i, { ...t, perMinute: Number(e.target.value) })} /></td>
                  <td><input aria-label={`${t.name} minimum`} type="number" min={0} value={t.minFare} onChange={(e) => setType(i, { ...t, minFare: Number(e.target.value) })} /></td>
                  <td><input aria-label={`${t.name} seats`} type="number" min={1} max={14} value={t.seats} onChange={(e) => setType(i, { ...t, seats: Number(e.target.value) })} /></td>
                  <td><input aria-label={`${t.name} year`} type="number" min={0} value={t.minYear} onChange={(e) => setType(i, { ...t, minYear: Number(e.target.value) })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h3 className="panel-subtitle">Busy times</h3>
        <div className="grid-2">
          <Field label="Busy-time prices">{sel(v.busyEnabled, onOff('busyEnabled'))}</Field>
          <Field label="Highest multiplier (cap)" hint="1.5 = at most 50% more">{(p) => <input {...p} type="number" min={1} max={5} step={0.05} value={v.busyMaxMultiplier} onChange={num('busyMaxMultiplier')} />}</Field>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Label</th><th scope="col">Days</th><th scope="col">From (hour)</th><th scope="col">To (hour)</th><th scope="col">×</th><th scope="col" /></tr></thead>
            <tbody>
              {v.busyRules.map((r, i) => (
                <tr key={i}>
                  <td><input aria-label="Busy time label" value={r.label} onChange={(e) => setRule(i, { ...r, label: e.target.value })} /></td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {DAYS.map((day, n) => (
                        <label key={day} className="small" style={{ display: 'flex', gap: 2, alignItems: 'center' }}>
                          <input type="checkbox" checked={r.days.includes(n)} onChange={(e) => setRule(i, { ...r, days: e.target.checked ? [...r.days, n].sort() : r.days.filter((x) => x !== n) })} />{day}
                        </label>
                      ))}
                    </div>
                  </td>
                  <td><input aria-label="From hour" type="number" min={0} max={23} value={r.startHour} onChange={(e) => setRule(i, { ...r, startHour: Number(e.target.value) })} /></td>
                  <td><input aria-label="To hour" type="number" min={0} max={23} value={r.endHour} onChange={(e) => setRule(i, { ...r, endHour: Number(e.target.value) })} /></td>
                  <td><input aria-label="Multiplier" type="number" min={1} max={5} step={0.05} value={r.multiplier} onChange={(e) => setRule(i, { ...r, multiplier: Number(e.target.value) })} /></td>
                  <td><Button size="sm" variant="danger" onClick={() => setV({ ...v, busyRules: v.busyRules.filter((_, j) => j !== i) })}>Remove</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button size="sm" onClick={() => setV({ ...v, busyRules: [...v.busyRules, { id: `busy-${Date.now().toString(36)}`, label: 'New busy time', days: [1, 2, 3, 4, 5], startHour: 7, endHour: 9, multiplier: 1.1 }] })}>Add busy time</Button>

        <h3 className="panel-subtitle">Matching</h3>
        <div className="grid-2">
          <Field label="First search (km)">{(p) => <input {...p} type="number" min={0.5} max={100} step={0.5} value={v.radiusKm} onChange={num('radiusKm')} />}</Field>
          <Field label="Widest search (km)">{(p) => <input {...p} type="number" min={0.5} max={200} step={0.5} value={v.maxRadiusKm} onChange={num('maxRadiusKm')} />}</Field>
          <Field label="Seconds a driver has to accept">{(p) => <input {...p} type="number" min={5} max={120} value={v.acceptSeconds} onChange={num('acceptSeconds')} />}</Field>
          <Field label="Drivers asked before searching wider">{(p) => <input {...p} type="number" min={1} max={20} value={v.roundsBeforeWiden} onChange={num('roundsBeforeWiden')} />}</Field>
          <Field label="Request expires after (minutes)" hint="Nothing was paid.">{(p) => <input {...p} type="number" min={1} max={60} value={v.offerMinutes} onChange={num('offerMinutes')} />}</Field>
        </div>

        <h3 className="panel-subtitle">Fees, payment and cash</h3>
        <div className="grid-2">
          <Field label="Free waiting at pickup (minutes)">{(p) => <input {...p} type="number" min={0} max={60} value={v.waitingGraceMinutes} onChange={num('waitingGraceMinutes')} />}</Field>
          <Field label="Waiting after that (M per minute)">{(p) => <input {...p} type="number" min={0} step={0.5} value={v.waitingPerMinute} onChange={num('waitingPerMinute')} />}</Field>
          <Field label="Each extra stop (M)">{(p) => <input {...p} type="number" min={0} value={v.stopFee} onChange={num('stopFee')} />}</Field>
          <Field label="Most extra stops">{(p) => <input {...p} type="number" min={0} max={5} value={v.maxStops} onChange={num('maxStops')} />}</Field>
          <Field label="Free cancelling after a driver accepts (minutes)">{(p) => <input {...p} type="number" min={0} max={60} value={v.cancelGraceMinutes} onChange={num('cancelGraceMinutes')} />}</Field>
          <Field label="Cancellation fee to the driver (M)">{(p) => <input {...p} type="number" min={0} value={v.cancelFee} onChange={num('cancelFee')} />}</Field>
          <Field label="“PIN at the end”: minutes to pay" hint="After that it’s owed.">{(p) => <input {...p} type="number" min={1} max={120} value={v.payAtEndMinutes} onChange={num('payAtEndMinutes')} />}</Field>
          <Field label="Most a driver may owe from cash (M)" hint="Rides and food deliveries; over it they can’t go online.">{(p) => <input {...p} type="number" min={0} value={v.driverDebtLimit} onChange={num('driverDebtLimit')} />}</Field>
          <Field label="Largest tip (M)">{(p) => <input {...p} type="number" min={0} value={v.tipMax} onChange={num('tipMax')} />}</Field>
        </div>

        <h3 className="panel-subtitle">Someone else pays</h3>
        <p className="muted small">
          The passenger names an EcoCash number; that person approves with their PIN before a driver is found, and is charged when the trip ends,
          up to the upfront price × the cap factor. Above the cap comes from the passenger. If the payer is short at the end, the driver is still paid
          and the passenger owes it. Placeholders until ETL confirms.
        </p>
        <div className="grid-2">
          <Field label="Ask someone to pay">{sel(v.payerEnabled, onOff('payerEnabled'))}</Field>
          <Field label="Minutes the payer has to approve">{(p) => <input {...p} type="number" min={1} max={60} value={v.payerMinutes} onChange={num('payerMinutes')} />}</Field>
          <Field label="Cap (× the upfront price)" hint="1.3 = up to 30% over, for waiting and extras.">{(p) => <input {...p} type="number" min={1} max={3} step={0.05} value={v.payerCapFactor} onChange={num('payerCapFactor')} />}</Field>
        </div>

        <h3 className="panel-subtitle">Booking ahead and trip watch</h3>
        <div className="grid-2">
          <Field label="Start finding a driver (minutes before)">{(p) => <input {...p} type="number" min={5} max={180} value={v.scheduleLeadMinutes} onChange={num('scheduleLeadMinutes')} />}</Field>
          <Field label="Book at most (days ahead)">{(p) => <input {...p} type="number" min={1} max={60} value={v.scheduleMaxDays} onChange={num('scheduleMaxDays')} />}</Field>
          <Field label="Alert when off the route by (km)">{(p) => <input {...p} type="number" min={0.2} max={50} step={0.1} value={v.deviationKm} onChange={num('deviationKm')} />}</Field>
          <Field label="Alert when stopped for (minutes)">{(p) => <input {...p} type="number" min={1} max={120} value={v.longStopMinutes} onChange={num('longStopMinutes')} />}</Field>
        </div>

        <h3 className="panel-subtitle">Popular places</h3>
        <p className="muted small">Shown to passengers as quick drop-offs, and used to name routes in reports. Coordinates are approximate: check them on a map.</p>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Id</th><th scope="col">Name</th><th scope="col">Latitude</th><th scope="col">Longitude</th><th scope="col" /></tr></thead>
            <tbody>
              {v.places.map((p, i) => (
                <tr key={i}>
                  <td><input aria-label="Place id" value={p.id} onChange={(e) => setPlace(i, { ...p, id: e.target.value.toLowerCase() })} /></td>
                  <td><input aria-label="Place name" value={p.name} onChange={(e) => setPlace(i, { ...p, name: e.target.value })} /></td>
                  <td><input aria-label="Latitude" type="number" step={0.0001} value={p.lat} onChange={(e) => setPlace(i, { ...p, lat: Number(e.target.value) })} /></td>
                  <td><input aria-label="Longitude" type="number" step={0.0001} value={p.lng} onChange={(e) => setPlace(i, { ...p, lng: Number(e.target.value) })} /></td>
                  <td><Button size="sm" variant="danger" onClick={() => setV({ ...v, places: v.places.filter((_, j) => j !== i) })}>Remove</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button size="sm" onClick={() => setV({ ...v, places: [...v.places, { id: `place-${v.places.length + 1}`, name: 'New place', lat: -29.31, lng: 27.48 }] })}>Add place</Button>

        <h3 className="panel-subtitle">Typed place search</h3>
        <p className="muted small">
          Passengers can always type: matches come from their Home/Work, past drop-offs, the popular places above and the agents and merchants map.
          Turning this on also asks an outside map search for the typed words (only the words and a rough area, never who is asking). Off until ETL agrees a provider.
        </p>
        <div className="grid-2">
          <Field label="Outside map search">{sel(v.geocodeEnabled, (e) => setV({ ...v, geocodeEnabled: e.target.value === 'on' }))}</Field>
          <Field label="Provider" hint="OpenStreetMap Nominatim: free, at most 1 search a second. A paid provider with a key can be added later.">
            {(p) => <select {...p} value={v.geocodeProvider} onChange={() => setV({ ...v, geocodeProvider: 'nominatim' })}><option value="nominatim">OpenStreetMap (Nominatim)</option></select>}
          </Field>
          <Field label="Search address (https)">{(p) => <input {...p} value={v.geocodeUrl} onChange={(e) => setV({ ...v, geocodeUrl: e.target.value })} />}</Field>
        </div>

        <h3 className="panel-subtitle">What drivers must give</h3>
        <p className="muted small">
          The app’s driver sign-up shows exactly this list. The car from the front (plate visible) is always required: passengers see it on the driver card.
          Nothing else a driver gives is ever shown to passengers. Drivers already approved are asked for a newly required item when they next go online.
        </p>
        <div className="grid-2">
          <Field label="Days to give a newly required item" hint="Also to replace an item sent back. 0 = before going online again.">
            {(p) => <input {...p} type="number" min={0} max={90} value={v.newItemGraceDays} onChange={num('newItemGraceDays')} />}
          </Field>
          <Field label="Remind before a document expires (days)">{(p) => <input {...p} type="number" min={1} max={120} value={v.expiryReminderDays} onChange={num('expiryReminderDays')} />}</Field>
        </div>
        <DriverItemsEditor items={v.driverItems} onChange={(driverItems) => setV({ ...v, driverItems })} />
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function RidesPage() {
  return (
    <>
      <PageHeader title="Rides" subtitle="Ride hailing: drivers and ride types, live trips, safety alerts, unpaid trips, complaints and every price and fee." />
      <SummaryCard />
      <AlertsCard />
      <TripsCard />
      <DriversCard />
      <DebtsCard />
      <ReportsCard />
      <SettingsCard />
    </>
  )
}
