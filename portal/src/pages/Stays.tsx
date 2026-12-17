import { useEffect, useState, type FormEvent } from 'react'
import {
  STAY_AMENITIES, STAY_DISTRICTS, STAY_PROPERTY_TYPES, type StayAdminProperty, type StayAmenity, type StayBooking, type StayBookingStatus,
  type StayPropertyBody, type StayRoom, type StayRoomBody, type StaySettings,
} from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

const STATUS: Record<StayBookingStatus, { label: string; chip: string }> = {
  confirmed: { label: 'Confirmed', chip: 'chip-neutral' },
  checked_in: { label: 'Checked in', chip: 'chip-ok' },
  completed: { label: 'Stayed', chip: 'chip-ok' },
  cancelled: { label: 'Cancelled', chip: 'chip-cancelled' },
  no_show: { label: 'No-show', chip: 'chip-suspended' },
  disputed: { label: 'Disputed', chip: 'chip-suspended' },
}
const TYPE = { hotel: 'Hotel', guesthouse: 'Guest house', lodge: 'Lodge', bnb: 'B&B' } as const
const AMENITY: Record<StayAmenity, string> = {
  wifi: 'Wi-Fi', parking: 'Parking', breakfast: 'Breakfast', restaurant: 'Restaurant', bar: 'Bar', pool: 'Pool', dstv: 'DStv',
  backup_power: 'Backup power', airport_shuttle: 'Airport shuttle', conference: 'Conference', laundry: 'Laundry', fireplace: 'Fireplace',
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
  const s = useAsync(() => api.stays.summary(), [])
  return (
    <Card title="Last 30 days">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <div className="kpi-grid">
            <Kpi label="Bookings" value={formatCount(d.bookings30d)} hint={`${formatCount(d.nights30d)} room-nights`} />
            <Kpi label="Revenue" value={formatMoney(d.revenue30d)} hint="Paid by guests" />
            <Kpi label="Commission" value={formatMoney(d.commission30d)} />
            <Kpi label="Occupancy" value={`${Math.round(d.occupancy30d * 100)}%`} hint={`${formatCount(d.rooms)} rooms on offer`} />
            <Kpi label="Held for guests" value={formatMoney(d.held)} hint="Until check-in" />
            <Kpi label="Open disputes" value={formatCount(d.openDisputes)} />
            <Kpi label="Places" value={formatCount(d.published)} hint={`${formatCount(d.properties)} in total`} />
          </div>
        )}
      </ListState>
    </Card>
  )
}

const emptyProperty = (): StayPropertyBody => ({
  ownerCode: '', name: '', type: 'guesthouse', district: 'Maseru', town: '', address: '', lat: null, lng: null, phone: '', description: '',
  photos: [], amenities: [], checkInTime: '14:00', checkOutTime: '10:00', freeCancelDays: null, published: false,
})
const bodyOf = (p: StayAdminProperty): StayPropertyBody => ({
  ownerCode: p.owner?.code ?? '', name: p.name, type: p.type, district: p.district, town: p.town, address: p.address, lat: p.lat ?? null, lng: p.lng ?? null,
  phone: p.phone ?? '', description: p.description, photos: p.photos, amenities: p.amenities, checkInTime: p.checkInTime, checkOutTime: p.checkOutTime,
  freeCancelDays: p.freeCancelDays, published: p.published,
})
const emptyRoom = (): StayRoomBody => ({ name: '', adults: 2, children: 0, beds: '', price: 500, weekendPrice: null, quantity: 1, photos: [], enabled: true, sort: 0 })
const roomBody = (r: StayRoom): StayRoomBody => ({ name: r.name, adults: r.adults, children: r.children, beds: r.beds, price: r.price, weekendPrice: r.weekendPrice ?? null, quantity: r.quantity, photos: r.photos, enabled: r.enabled, sort: r.sort })
const numOrNull = (v: string) => (v.trim() === '' ? null : Number(v))

/** Create or edit a place: owner merchant (by code), details, photos (URLs), amenities, times, policy, published. */
function PropertyForm({ initial, id, onDone, onCancel }: { initial: StayPropertyBody; id: string | null; onDone: () => void; onCancel: () => void }) {
  const toast = useToast()
  const [v, setV] = useState(initial)
  const [busy, setBusy] = useState(false)
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const body = { ...v, photos: v.photos.map((x) => x.trim()).filter(Boolean), phone: v.phone?.trim() || undefined }
      const saved = id ? await api.stays.updateProperty(id, body) : await api.stays.createProperty(body)
      toast.success(`${saved.name} saved.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={save} noValidate className="card card-inset" style={{ marginBottom: 12 }}>
      <div className="grid-2">
        <Field label="Name">{(p) => <input {...p} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />}</Field>
        <Field label="Owner merchant code" hint="The EcoCash merchant paid for bookings and who manages it in EcoCash Business.">
          {(p) => <input {...p} value={v.ownerCode} onChange={(e) => setV({ ...v, ownerCode: e.target.value })} />}
        </Field>
        <Field label="Type">
          {(p) => <select {...p} value={v.type} onChange={(e) => setV({ ...v, type: e.target.value as StayPropertyBody['type'] })}>{STAY_PROPERTY_TYPES.map((t) => <option key={t} value={t}>{TYPE[t]}</option>)}</select>}
        </Field>
        <Field label="District">
          {(p) => <select {...p} value={v.district} onChange={(e) => setV({ ...v, district: e.target.value })}>{STAY_DISTRICTS.map((d) => <option key={d} value={d}>{d}</option>)}</select>}
        </Field>
        <Field label="Town or village">{(p) => <input {...p} value={v.town} onChange={(e) => setV({ ...v, town: e.target.value })} />}</Field>
        <Field label="Address">{(p) => <input {...p} value={v.address} onChange={(e) => setV({ ...v, address: e.target.value })} />}</Field>
        <Field label="Latitude" hint="Optional, for the map link (e.g. -29.31).">{(p) => <input {...p} type="number" step="0.0001" value={v.lat ?? ''} onChange={(e) => setV({ ...v, lat: numOrNull(e.target.value) })} />}</Field>
        <Field label="Longitude">{(p) => <input {...p} type="number" step="0.0001" value={v.lng ?? ''} onChange={(e) => setV({ ...v, lng: numOrNull(e.target.value) })} />}</Field>
        <Field label="Public phone" hint="Shown to guests (reception, not a personal number).">{(p) => <input {...p} value={v.phone ?? ''} onChange={(e) => setV({ ...v, phone: e.target.value })} />}</Field>
        <Field label="Free cancellation (days before check-in)" hint="Empty = the default in Settings.">
          {(p) => <input {...p} type="number" min={0} max={60} value={v.freeCancelDays ?? ''} onChange={(e) => setV({ ...v, freeCancelDays: numOrNull(e.target.value) })} />}
        </Field>
        <Field label="Check-in from">{(p) => <input {...p} type="time" value={v.checkInTime} onChange={(e) => setV({ ...v, checkInTime: e.target.value })} />}</Field>
        <Field label="Check-out by">{(p) => <input {...p} type="time" value={v.checkOutTime} onChange={(e) => setV({ ...v, checkOutTime: e.target.value })} />}</Field>
      </div>
      <Field label="Description">{(p) => <textarea {...p} rows={3} value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} />}</Field>
      <Field label="Photo URLs" hint="One per line. Upload images under App content › Branding/Adverts and paste the links, or use a hosted URL.">
        {(p) => <textarea {...p} rows={3} value={v.photos.join('\n')} onChange={(e) => setV({ ...v, photos: e.target.value.split('\n') })} />}
      </Field>
      <fieldset style={{ border: 0, padding: 0, margin: '8px 0' }}>
        <legend className="small muted">Amenities</legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {STAY_AMENITIES.map((a) => (
            <label key={a} className="small">
              <input type="checkbox" checked={v.amenities.includes(a)} onChange={(e) => setV({ ...v, amenities: e.target.checked ? [...v.amenities, a] : v.amenities.filter((x) => x !== a) })} /> {AMENITY[a]}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="small"><input type="checkbox" checked={v.published} onChange={(e) => setV({ ...v, published: e.target.checked })} /> Published (guests can find and book it)</label>
      <div className="dialog-foot">
        <Button onClick={onCancel}>Cancel</Button>
        <WriteButton type="submit" variant="primary" busy={busy}>{id ? 'Save place' : 'Add place'}</WriteButton>
      </div>
    </form>
  )
}

function RoomForm({ propertyId, room, onDone, onCancel }: { propertyId: string; room: StayRoom | null; onDone: () => void; onCancel: () => void }) {
  const toast = useToast()
  const [v, setV] = useState<StayRoomBody>(room ? roomBody(room) : emptyRoom())
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      const body = { ...v, photos: v.photos.map((x) => x.trim()).filter(Boolean) }
      if (room) await api.stays.updateRoom(room.id, body)
      else await api.stays.createRoom(propertyId, body)
      toast.success(`${v.name} saved.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="card card-inset" style={{ margin: '8px 0' }}>
      <div className="grid-2">
        <Field label="Room type">{(p) => <input {...p} placeholder="Standard double" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />}</Field>
        <Field label="Beds">{(p) => <input {...p} placeholder="1 queen bed" value={v.beds} onChange={(e) => setV({ ...v, beds: e.target.value })} />}</Field>
        <Field label="Adults per room">{(p) => <input {...p} type="number" min={1} max={20} value={v.adults} onChange={(e) => setV({ ...v, adults: Number(e.target.value) })} />}</Field>
        <Field label="Children per room">{(p) => <input {...p} type="number" min={0} max={20} value={v.children} onChange={(e) => setV({ ...v, children: Number(e.target.value) })} />}</Field>
        <Field label="Price per night (M)">{(p) => <input {...p} type="number" min={1} step={10} value={v.price} onChange={(e) => setV({ ...v, price: Number(e.target.value) })} />}</Field>
        <Field label="Friday & Saturday night (M)" hint="Optional.">{(p) => <input {...p} type="number" min={1} step={10} value={v.weekendPrice ?? ''} onChange={(e) => setV({ ...v, weekendPrice: numOrNull(e.target.value) })} />}</Field>
        <Field label="Number of rooms">{(p) => <input {...p} type="number" min={0} max={1000} value={v.quantity} onChange={(e) => setV({ ...v, quantity: Number(e.target.value) })} />}</Field>
        <Field label="Order">{(p) => <input {...p} type="number" min={0} max={1000} value={v.sort} onChange={(e) => setV({ ...v, sort: Number(e.target.value) })} />}</Field>
      </div>
      <Field label="Photo URLs" hint="One per line.">{(p) => <textarea {...p} rows={2} value={v.photos.join('\n')} onChange={(e) => setV({ ...v, photos: e.target.value.split('\n') })} />}</Field>
      <label className="small"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Taking bookings</label>
      <div className="dialog-foot">
        <Button size="sm" onClick={onCancel}>Cancel</Button>
        <WriteButton size="sm" variant="primary" busy={busy} disabled={v.name.trim().length < 2 || !(v.price > 0)} onClick={save}>{room ? 'Save room' : 'Add room'}</WriteButton>
      </div>
    </div>
  )
}

function PropertiesCard({ onChanged }: { onChanged: () => void }) {
  const list = useAsync(() => api.stays.properties(), [])
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  const [room, setRoom] = useState<{ propertyId: string; room: StayRoom | null } | null>(null)
  const done = () => { setEditing(null); setRoom(null); list.reload(); onChanged() }
  return (
    <Card title="Places" actions={editing ? undefined : <WriteButton size="sm" variant="primary" onClick={() => setEditing('new')}>Add place</WriteButton>}>
      {editing === 'new' && <PropertyForm initial={emptyProperty()} id={null} onDone={done} onCancel={() => setEditing(null)} />}
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No places yet">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Place</th><th scope="col">Owner</th><th scope="col">Rooms</th><th scope="col">Rating</th><th scope="col">Status</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((p) => (
                  editing === p.id ? (
                    <tr key={p.id}><td colSpan={6}><PropertyForm initial={bodyOf(p)} id={p.id} onDone={done} onCancel={() => setEditing(null)} /></td></tr>
                  ) : (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name}</strong>
                        <div className="muted small">{TYPE[p.type]} · {p.town}, {p.district}</div>
                        <div className="muted small">Free cancellation {p.freeCancelDays} days before · {p.checkInTime}–{p.checkOutTime}</div>
                      </td>
                      <td>{p.owner?.name ?? '–'}<div className="muted small mono">{p.owner?.code}</div></td>
                      <td>
                        {p.rooms.map((r) => (
                          <div key={r.id} className="small">
                            <button type="button" className="link" onClick={() => setRoom({ propertyId: p.id, room: r })}>{r.name}</button>
                            {' '}· {r.quantity} × {formatMoney(r.price)}{r.weekendPrice ? ` (Fri/Sat ${formatMoney(r.weekendPrice)})` : ''}{r.enabled ? '' : ' · off'}
                          </div>
                        ))}
                        <WriteButton size="sm" onClick={() => setRoom({ propertyId: p.id, room: null })}>Add room type</WriteButton>
                        {room?.propertyId === p.id && <RoomForm key={room.room?.id ?? 'new'} propertyId={p.id} room={room.room} onDone={done} onCancel={() => setRoom(null)} />}
                      </td>
                      <td>{p.rating != null ? `${p.rating.toFixed(1)} ★ (${p.reviews})` : '–'}</td>
                      <td><span className={`chip ${p.published ? 'chip-ok' : 'chip-neutral'}`}>{p.published ? 'Published' : 'Hidden'}</span></td>
                      <td><WriteButton size="sm" onClick={() => setEditing(p.id)}>Edit</WriteButton></td>
                    </tr>
                  )
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

function Resolve({ b, onDone }: { b: StayBooking; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (outcome: 'refund' | 'release') => {
    setBusy(true)
    try {
      await api.stays.resolve(b.id, { outcome, note })
      toast.success(outcome === 'refund' ? `${b.reference}: the guest got ${formatMoney(b.total)} back.` : `${b.reference}: the property was paid.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 220 }}>
      <input aria-label={`Decision note for ${b.reference}`} placeholder="Note to both (required)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ display: 'flex', gap: 6 }}>
        <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('refund')}>Refund guest</WriteButton>
        <WriteButton size="sm" busy={busy} disabled={note.trim().length < 3} onClick={() => go('release')}>Pay property</WriteButton>
      </div>
    </div>
  )
}

function BookingsCard({ version }: { version: number }) {
  const [status, setStatus] = useState<StayBookingStatus | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.stays.bookings({ status, page }), [status, page, version])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Bookings">
      <div className="filters">
        <FilterChip id="stay-status" label="Status" value={status}
          options={(Object.keys(STATUS) as StayBookingStatus[]).map((k) => ({ value: k, label: STATUS[k].label, count: counts[`status:${k}`] ?? 0 }))}
          onChange={(v) => { setStatus(v as StayBookingStatus | ''); setPage(1) }} allLabel={`All (${counts['status:all'] ?? 0})`} />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No bookings yet">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Booking</th><th scope="col">Guest</th><th scope="col">Stay</th>
                    <th scope="col" className="num">Total</th><th scope="col" className="num">Commission</th><th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {d.items.map((b) => (
                    <tr key={b.id}>
                      <td><div className="mono">{b.reference}</div><div className="muted small">{b.property.name}</div><div className="muted small">{formatMaseru(b.createdAt)}</div></td>
                      <td>{b.guestName}{b.guest ? <div className="muted small">{b.guest.name} · {formatMsisdn(b.guest.msisdn)}</div> : null}</td>
                      <td>{b.checkIn} → {b.checkOut}<div className="muted small">{b.nights} night{b.nights === 1 ? '' : 's'} · {b.rooms} × {b.room.name}</div></td>
                      <td className="num">{formatMoney(b.total)}{b.refunded > 0 ? <div className="muted small">−{formatMoney(b.refunded)} refunded</div> : null}</td>
                      <td className="num">{formatMoney(b.commission)}</td>
                      <td>
                        <span className={`chip ${STATUS[b.status].chip}`}>{STATUS[b.status].label}</span>
                        {!b.released && b.status !== 'cancelled' ? <div className="muted small">Held</div> : null}
                        {b.disputeReason ? <div className="small">“{b.disputeReason}”</div> : null}
                        {b.resolution ? <div className="muted small">{b.resolution}</div> : null}
                        {b.status === 'disputed' ? <Resolve b={b} onDone={list.reload} /> : null}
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

function ReviewsCard() {
  const toast = useToast()
  const list = useAsync(() => api.stays.reviews(), [])
  const hide = async (id: string, hidden: boolean) => {
    try {
      await api.stays.hideReview(id, hidden)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Reviews">
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No reviews yet">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Place</th><th scope="col">Rating</th><th scope="col">Comment</th><th scope="col">Status</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((r) => (
                  <tr key={r.id}>
                    <td>{r.propertyName}<div className="muted small">{r.guestName} · {formatMaseru(r.createdAt)}</div></td>
                    <td>{'★'.repeat(r.rating)}{'☆'.repeat(5 - r.rating)}</td>
                    <td>{r.comment ?? <span className="muted">–</span>}</td>
                    <td><span className={`chip ${r.hidden ? 'chip-cancelled' : 'chip-ok'}`}>{r.hidden ? 'Hidden' : 'Shown'}</span></td>
                    <td>{r.hidden
                      ? <WriteButton size="sm" onClick={() => hide(r.id, false)}>Show</WriteButton>
                      : <WriteButton size="sm" variant="danger" onClick={() => hide(r.id, true)}>Hide</WriteButton>}</td>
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

/** Commission, service fee and the cancellation policy. PLACEHOLDERS until ETL confirms. */
function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.stays.settings(), [])
  const [v, setV] = useState<StaySettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const num = (k: keyof StaySettings) => (e: { target: { value: string } }) => setV({ ...v, [k]: Number(e.target.value) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.stays.saveSettings(v))
      toast.success('Hotels & stays settings saved.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Settings">
      <p className="muted small"><span className="chip chip-suspended">Placeholder</span> Commission, fee and policy values are placeholders until ETL confirms them.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Hotels & stays in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="ETL commission (%)" hint="Of the room price, kept when the property is paid.">{(p) => <input {...p} type="number" min={0} max={50} step={0.5} value={v.commissionPercent} onChange={num('commissionPercent')} />}</Field>
          <Field label="Service fee per booking (M)" hint="Added to the guest's total; 0 = none.">{(p) => <input {...p} type="number" min={0} max={1000} step={1} value={v.serviceFee} onChange={num('serviceFee')} />}</Field>
          <Field label="Free cancellation (days before check-in)" hint="Default for places without their own.">{(p) => <input {...p} type="number" min={0} max={60} value={v.freeCancelDays} onChange={num('freeCancelDays')} />}</Field>
          <Field label="Late cancel / no-show: share kept (%)" hint="100 = non-refundable after the free period.">{(p) => <input {...p} type="number" min={0} max={100} value={v.lateCancelKeptPercent} onChange={num('lateCancelKeptPercent')} />}</Field>
          <Field label="Pay the property automatically after (days)" hint="Counted from check-in, if they didn't check the guest in and there's no dispute.">{(p) => <input {...p} type="number" min={0} max={30} value={v.autoReleaseDays} onChange={num('autoReleaseDays')} />}</Field>
          <Field label="Most nights per booking">{(p) => <input {...p} type="number" min={1} max={90} value={v.maxNights} onChange={num('maxNights')} />}</Field>
          <Field label="Most rooms per booking">{(p) => <input {...p} type="number" min={1} max={20} value={v.maxRooms} onChange={num('maxRooms')} />}</Field>
        </div>
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function StaysPage() {
  const [version, setVersion] = useState(0)
  return (
    <>
      <PageHeader title="Hotels & stays" subtitle="Hotels, guest houses, lodges and B&Bs in Lesotho run by EcoCash merchants: places, room types, bookings, reviews and the rules shown in the app." />
      <SummaryCard />
      <PropertiesCard onChanged={() => setVersion((n) => n + 1)} />
      <BookingsCard version={version} />
      <ReviewsCard />
      <SettingsCard />
    </>
  )
}
