import { useEffect, useState, type FormEvent } from 'react'
import type { AdminRideDriver, RideDriverStatus, RidePopularPlace, RideReportReason, RideSettings, RideStatus } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'
import { openDocument } from './EcoSure'

// Rides (ride hailing, ETL BRS v1.1): drivers to approve, trips, incident reports, and the rules (minimum fares,
// commission, radius). Placeholders until ETL confirms; the BRS says 15% commission in §4 and 5% in §5–7.

const TRIP: Record<RideStatus, { label: string; chip: string }> = {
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
              <Kpi label="Now" value={`${formatCount(d.openRequests)} waiting`} hint={`${formatCount(d.activeTrips)} trips in progress`} />
              <Kpi label="Open reports" value={formatCount(d.openReports)} />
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

/** Approve, reject, suspend or reactivate a driver. Rejecting or suspending needs a reason (sent to the driver). */
function Decide({ d, onDone }: { d: AdminRideDriver; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (status: 'approved' | 'rejected' | 'suspended') => {
    setBusy(true)
    try {
      await api.rides.decide(d.userId, { status, note: note.trim() || undefined })
      toast.success(`${d.name}: ${DRIVER[status].label.toLowerCase()}.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 220 }}>
      <input aria-label={`Reason for ${d.name}`} placeholder="Reason (needed to reject or suspend)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {d.status !== 'approved' && <WriteButton size="sm" busy={busy} disabled={d.age < 21} onClick={() => go('approved')}>{d.status === 'suspended' ? 'Reactivate' : 'Approve'}</WriteButton>}
        {d.status === 'pending' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('rejected')}>Reject</WriteButton>}
        {d.status === 'approved' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('suspended')}>Suspend</WriteButton>}
      </div>
    </div>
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
                <tr><th scope="col">Driver</th><th scope="col">Vehicle</th><th scope="col">Documents</th><th scope="col">Rating</th><th scope="col">Status</th><th scope="col" /></tr>
              </thead>
              <tbody>
                {data.items.map((d) => (
                  <tr key={d.userId}>
                    <td>
                      {d.name}<div className="muted small">{formatMsisdn(d.msisdn)}</div>
                      <div className={`small ${d.age < 21 ? 'text-danger' : 'muted'}`}>Born {d.dateOfBirth} · {d.age} years{d.age < 21 ? ' (under 21)' : ''}</div>
                    </td>
                    <td>{d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} ({d.vehicle.year})<div className="mono small">{d.vehicle.plate}</div></td>
                    <td>
                      <div className="small">Licence {d.licenceNumber}</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                        {d.hasLicencePhoto && <Button size="sm" onClick={() => view(d, 'licence')}>Licence</Button>}
                        {d.hasDiscPhoto && <Button size="sm" onClick={() => view(d, 'disc')}>Disc</Button>}
                      </div>
                    </td>
                    <td>{d.rating != null ? `★ ${d.rating.toFixed(1)}` : '–'}<div className="muted small">{formatCount(d.trips)} trips</div></td>
                    <td>
                      <span className={`chip ${DRIVER[d.status].chip}`}>{DRIVER[d.status].label}</span>
                      {d.online ? <div className="small">● Online</div> : null}
                      {d.note ? <div className="muted small">{d.note}</div> : null}
                    </td>
                    <td><Decide d={d} onDone={list.reload} /></td>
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
  const [status, setStatus] = useState<RideStatus | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.rides.trips({ status, page }), [status, page])
  const counts = list.data?.counts ?? {}
  const cancel = async (id: string, ref: string) => {
    const reason = window.prompt(`Cancel ${ref} and give the passenger their fare back. Reason:`)
    if (!reason || reason.trim().length < 3) return
    try {
      await api.rides.cancelTrip(id, reason.trim())
      toast.success(`${ref} cancelled. The fare went back to the passenger.`)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Trips">
      <div className="filters">
        <FilterChip id="ride-trip-status" label="Status" value={status}
          options={(Object.keys(TRIP) as RideStatus[]).map((k) => ({ value: k, label: TRIP[k].label, count: counts[k] ?? 0 }))}
          onChange={(v) => { setStatus(v as RideStatus | ''); setPage(1) }} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No trips yet">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Trip</th><th scope="col">Route</th><th scope="col">Passenger / driver</th><th scope="col" className="num">Fare</th><th scope="col" className="num">Commission</th><th scope="col">Status</th></tr>
                </thead>
                <tbody>
                  {d.items.map((r) => (
                    <tr key={r.id}>
                      <td><div className="mono">{r.reference}</div><div className="muted small">{formatMaseru(r.createdAt)}{r.night ? ' · night' : ''}</div></td>
                      <td>{r.pickup.name} → {r.drop.name}<div className="muted small">{r.distanceKm} km</div></td>
                      <td>{r.passengerName}<div className="muted small">{r.driverName ?? '–'}</div></td>
                      <td className="num">{formatMoney(r.fare)}</td>
                      <td className="num">{formatMoney(r.commission)}</td>
                      <td>
                        <span className={`chip ${TRIP[r.status].chip}`}>{TRIP[r.status].label}</span>
                        {r.cancelledBy ? <div className="muted small">By {r.cancelledBy}{r.cancelReason ? `: ${r.cancelReason}` : ''}</div> : null}
                        {r.driverStars ? <div className="small">Driver ★ {r.driverStars}</div> : null}
                        {r.passengerStars ? <div className="small">Passenger ★ {r.passengerStars}</div> : null}
                        {['requested', 'accepted', 'arrived', 'in_trip'].includes(r.status) && (
                          <WriteButton size="sm" variant="danger" onClick={() => cancel(r.id, r.reference)}>Cancel and refund</WriteButton>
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
    <Card title="Incident reports">
      <p className="muted small">ETL doesn’t monitor trips; passengers and drivers report problems here. Repeated reports or low ratings can lead to suspension.</p>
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
  const setPlace = (i: number, p: RidePopularPlace) => setV({ ...v, places: v.places.map((x, j) => (j === i ? p : x)) })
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
  return (
    <Card title="Settings">
      <p className="muted small">Placeholders until ETL confirms. The BRS gives 15% commission in §4 and 5% in §5–7; 5% is set.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Rides in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="ETL commission (%)" hint="Kept from each completed fare; the rest goes to the driver.">
            {(p) => <input {...p} type="number" min={0} max={50} step={0.5} value={v.commissionPercent} onChange={num('commissionPercent')} />}
          </Field>
          <Field label="Minimum fare by day (M)">{(p) => <input {...p} type="number" min={1} value={v.dayMinFare} onChange={num('dayMinFare')} />}</Field>
          <Field label="Minimum fare at night (M)">{(p) => <input {...p} type="number" min={1} value={v.nightMinFare} onChange={num('nightMinFare')} />}</Field>
          <Field label="Night starts (hour, Lesotho time)" hint="21 = 21:00">{(p) => <input {...p} type="number" min={0} max={23} value={v.nightStartHour} onChange={num('nightStartHour')} />}</Field>
          <Field label="Night ends (hour)" hint="6 = day rates from 06:00">{(p) => <input {...p} type="number" min={0} max={23} value={v.nightEndHour} onChange={num('nightEndHour')} />}</Field>
          <Field label="Send requests to drivers within (km)">{(p) => <input {...p} type="number" min={0.5} max={100} step={0.5} value={v.radiusKm} onChange={num('radiusKm')} />}</Field>
          <Field label="Request expires after (minutes)" hint="The fare goes back if no driver accepts.">{(p) => <input {...p} type="number" min={1} max={60} value={v.offerMinutes} onChange={num('offerMinutes')} />}</Field>
          <Field label="Suggested fare: base (M)">{(p) => <input {...p} type="number" min={0} value={v.suggestedBase} onChange={num('suggestedBase')} />}</Field>
          <Field label="Suggested fare: per km (M)">{(p) => <input {...p} type="number" min={0} step={0.5} value={v.suggestedPerKm} onChange={num('suggestedPerKm')} />}</Field>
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
      <PageHeader title="Rides" subtitle="Ride hailing: approve drivers, follow trips and reports, and set fares and commission. EcoCash only, no cash." />
      <SummaryCard />
      <DriversCard />
      <TripsCard />
      <ReportsCard />
      <SettingsCard />
    </>
  )
}
