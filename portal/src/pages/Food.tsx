import { useEffect, useState, type FormEvent } from 'react'
import type { AdminFoodRestaurant, FoodOrderStatus, FoodRestaurantStatus, FoodSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

// Food delivery (restaurants, Meituan-style): approve restaurants, follow orders, and set commission and fees.
// Couriers are Rides drivers who switched on Deliveries (approved on the Rides page). Placeholders until ETL confirms.

const ORDER: Record<FoodOrderStatus, { label: string; chip: string }> = {
  placed: { label: 'Waiting for restaurant', chip: 'chip-neutral' },
  accepted: { label: 'Accepted', chip: 'chip-neutral' },
  preparing: { label: 'Cooking', chip: 'chip-neutral' },
  ready: { label: 'Ready', chip: 'chip-neutral' },
  picked_up: { label: 'On the way', chip: 'chip-neutral' },
  delivered: { label: 'Delivered', chip: 'chip-ok' },
  rejected: { label: 'Rejected', chip: 'chip-cancelled' },
  cancelled: { label: 'Cancelled', chip: 'chip-cancelled' },
  expired: { label: 'Not accepted in time', chip: 'chip-cancelled' },
}
const RESTAURANT: Record<FoodRestaurantStatus, { label: string; chip: string }> = {
  pending: { label: 'To check', chip: 'chip-neutral' },
  approved: { label: 'Live', chip: 'chip-ok' },
  rejected: { label: 'Rejected', chip: 'chip-cancelled' },
  suspended: { label: 'Suspended', chip: 'chip-suspended' },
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
  const s = useAsync(() => api.food.summary(), [])
  return (
    <Card title="Overview">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <div className="kpi-grid">
            <Kpi label="Delivered today" value={formatCount(d.ordersToday)} hint={`${formatCount(d.ordersMonth)} this month`} />
            <Kpi label="Food sales this month" value={formatMoney(d.salesMonth)} hint="Delivered orders" />
            <Kpi label="EcoCash earned" value={formatMoney(d.earnedMonth)} hint="Commission + service fees, this month" />
            <Kpi label="Now" value={`${formatCount(d.active)} open orders`} hint={`${formatCount(d.waitingCourier)} waiting for a courier`} />
            <Kpi label="Restaurants" value={formatCount(d.restaurants)} hint={`${formatCount(d.pendingRestaurants)} to check`} />
            <Kpi label="Couriers online" value={formatCount(d.couriersOnline)} hint="Rides drivers with Deliveries on" />
          </div>
        )}
      </ListState>
    </Card>
  )
}

function Decide({ r, onDone }: { r: AdminFoodRestaurant; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (status: 'approved' | 'rejected' | 'suspended') => {
    setBusy(true)
    try {
      await api.food.decide(r.id, { status, note: note.trim() || undefined })
      toast.success(`${r.name}: ${RESTAURANT[status].label.toLowerCase()}.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 220 }}>
      <input aria-label={`Reason for ${r.name}`} placeholder="Reason (needed to reject or suspend)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {r.status !== 'approved' && <WriteButton size="sm" busy={busy} onClick={() => go('approved')}>{r.status === 'suspended' ? 'Reactivate' : 'Approve'}</WriteButton>}
        {r.status === 'pending' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('rejected')}>Reject</WriteButton>}
        {r.status === 'approved' && <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('suspended')}>Suspend</WriteButton>}
      </div>
    </div>
  )
}

function RestaurantsCard() {
  const [status, setStatus] = useState<FoodRestaurantStatus | ''>('')
  const list = useAsync(() => api.food.restaurants(status || undefined), [status])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Restaurants">
      <p className="muted small">Merchants add restaurants in EcoCash Business › Kitchen. Check the business, its address and menu before approving; orders are paid to its merchant wallet.</p>
      <div className="filters">
        <FilterChip id="food-restaurant-status" label="Status" value={status}
          options={(Object.keys(RESTAURANT) as FoodRestaurantStatus[]).map((k) => ({ value: k, label: RESTAURANT[k].label, count: counts[k] ?? 0 }))}
          onChange={(v) => setStatus(v as FoodRestaurantStatus | '')} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No restaurants here">
        {(data) => (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th scope="col">Restaurant</th><th scope="col">Merchant</th><th scope="col">Hours</th><th scope="col">Menu</th><th scope="col" className="num">Delivered</th><th scope="col">Status</th><th scope="col" /></tr>
              </thead>
              <tbody>
                {data.items.map((r) => {
                  const dishes = r.menu.reduce((a, c) => a + c.items.length, 0) + r.other.length
                  return (
                    <tr key={r.id}>
                      <td>{r.name}<div className="muted small">{r.cuisine} · {r.address}</div><div className="muted small">Added {formatMaseru(r.createdAt)}</div></td>
                      <td>{r.owner.name}{r.owner.code ? <div className="mono small">{r.owner.code}</div> : null}</td>
                      <td className="small">{r.openTime === r.closeTime ? 'All day' : `${r.openTime}–${r.closeTime}`}<div className="muted">{r.prepMinutes} min · up to {r.radiusKm} km · min {formatMoney(r.minOrder)}</div></td>
                      <td className="small">{formatCount(dishes)} dishes in {formatCount(r.menu.length)} sections</td>
                      <td className="num">{formatCount(r.orders)}</td>
                      <td>
                        <span className={`chip ${RESTAURANT[r.status].chip}`}>{RESTAURANT[r.status].label}</span>
                        {!r.isOpen && r.status === 'approved' ? <div className="muted small">Not taking orders</div> : null}
                        {r.note ? <div className="muted small">{r.note}</div> : null}
                      </td>
                      <td><Decide r={r} onDone={list.reload} /></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

function OrdersCard() {
  const toast = useToast()
  const [status, setStatus] = useState<FoodOrderStatus | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.food.orders({ status, page }), [status, page])
  const counts = list.data?.counts ?? {}
  const cancel = async (id: string, ref: string) => {
    const reason = window.prompt(`Cancel ${ref} and give the customer all their money back. Reason:`)
    if (!reason || reason.trim().length < 3) return
    try {
      await api.food.cancel(id, reason.trim())
      toast.success(`${ref} cancelled. The customer got their money back.`)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Orders">
      <div className="filters">
        <FilterChip id="food-order-status" label="Status" value={status}
          options={(Object.keys(ORDER) as FoodOrderStatus[]).map((k) => ({ value: k, label: ORDER[k].label, count: counts[k] ?? 0 }))}
          onChange={(v) => { setStatus(v as FoodOrderStatus | ''); setPage(1) }} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No orders yet">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Order</th><th scope="col">Restaurant</th><th scope="col">Customer / courier</th><th scope="col" className="num">Food</th><th scope="col" className="num">Delivery</th><th scope="col" className="num">Total</th><th scope="col" className="num">Commission</th><th scope="col">Status</th></tr>
                </thead>
                <tbody>
                  {d.items.map((o) => (
                    <tr key={o.id}>
                      <td><div className="mono">{o.reference}</div><div className="muted small">{formatMaseru(o.createdAt)}</div></td>
                      <td>{o.restaurantName}</td>
                      <td>{o.customerName}<div className="muted small">{o.courierName ?? '–'}</div></td>
                      <td className="num">{formatMoney(o.subtotal)}</td>
                      <td className="num">{formatMoney(o.deliveryFee)}</td>
                      <td className="num">{formatMoney(o.total)}{o.payMethod === 'cash' ? <div className="muted small">Cash on delivery</div> : null}</td>
                      <td className="num">{formatMoney(o.commission)}</td>
                      <td>
                        <span className={`chip ${ORDER[o.status].chip}`}>{ORDER[o.status].label}</span>
                        {o.cancelledBy ? <div className="muted small">By {o.cancelledBy}{o.cancelReason ? `: ${o.cancelReason}` : ''}</div> : null}
                        {['placed', 'accepted', 'preparing', 'ready', 'picked_up'].includes(o.status) && (
                          <WriteButton size="sm" variant="danger" onClick={() => cancel(o.id, o.reference)}>Cancel and refund</WriteButton>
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

function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.food.settings(), [])
  const [v, setV] = useState<FoodSettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const num = (k: keyof FoodSettings) => (e: { target: { value: string } }) => setV({ ...v, [k]: Number(e.target.value) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.food.saveSettings(v))
      toast.success('Food settings saved.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Settings">
      <p className="muted small">Placeholders until ETL confirms: 10% commission, delivery M15 + M4/km, M2 service fee.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Food delivery in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="ETL commission on food (%)" hint="Kept from the food total; the rest goes to the restaurant.">
            {(p) => <input {...p} type="number" min={0} max={50} step={0.5} value={v.commissionPercent} onChange={num('commissionPercent')} />}
          </Field>
          <Field label="Delivery fee: base (M)" hint="All of the delivery fee goes to the courier.">{(p) => <input {...p} type="number" min={0} value={v.deliveryBase} onChange={num('deliveryBase')} />}</Field>
          <Field label="Delivery fee: per km (M)">{(p) => <input {...p} type="number" min={0} step={0.5} value={v.deliveryPerKm} onChange={num('deliveryPerKm')} />}</Field>
          <Field label="Service fee per order (M)" hint="Paid by the customer, kept by EcoCash.">{(p) => <input {...p} type="number" min={0} step={0.5} value={v.serviceFee} onChange={num('serviceFee')} />}</Field>
          <Field label="Restaurant must accept within (minutes)" hint="Otherwise the customer gets their money back.">{(p) => <input {...p} type="number" min={1} max={60} value={v.acceptMinutes} onChange={num('acceptMinutes')} />}</Field>
          <Field label="Ask couriers">
            {(p) => (
              <select {...p} value={v.dispatchAt} onChange={(e) => setV({ ...v, dispatchAt: e.target.value as FoodSettings['dispatchAt'] })}>
                <option value="accepted">When the restaurant accepts (courier arrives as food is ready)</option>
                <option value="ready">When the food is ready</option>
              </select>
            )}
          </Field>
          <Field label="Ask couriers within (km of the restaurant)" hint="Widens each time nobody takes it.">{(p) => <input {...p} type="number" min={0.5} max={50} step={0.5} value={v.courierRadiusKm} onChange={num('courierRadiusKm')} />}</Field>
          <Field label="Ask again, wider, after (minutes)">{(p) => <input {...p} type="number" min={1} max={60} value={v.offerMinutes} onChange={num('offerMinutes')} />}</Field>
          <Field label="Cash on delivery" hint="The courier collects the total; food + service fee comes from the courier’s wallet (or their Rides cash balance).">
            {(p) => (
              <select {...p} value={v.cashEnabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, cashEnabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="Largest cash order (M)">{(p) => <input {...p} type="number" min={1} value={v.maxCashOrder} onChange={num('maxCashOrder')} />}</Field>
          <Field label="Cash orders a day for new customers" hint="Until their first order is delivered.">{(p) => <input {...p} type="number" min={0} max={50} value={v.newCustomerCashPerDay} onChange={num('newCustomerCashPerDay')} />}</Field>
        </div>

        <h3 className="panel-subtitle">Cuisines</h3>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Id</th><th scope="col">Name</th><th scope="col" /></tr></thead>
            <tbody>
              {v.cuisines.map((c, i) => (
                <tr key={i}>
                  <td><input aria-label="Cuisine id" value={c.id} onChange={(e) => setV({ ...v, cuisines: v.cuisines.map((x, j) => (j === i ? { ...x, id: e.target.value.toLowerCase() } : x)) })} /></td>
                  <td><input aria-label="Cuisine name" value={c.name} onChange={(e) => setV({ ...v, cuisines: v.cuisines.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} /></td>
                  <td><Button size="sm" variant="danger" onClick={() => setV({ ...v, cuisines: v.cuisines.filter((_, j) => j !== i) })}>Remove</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button size="sm" onClick={() => setV({ ...v, cuisines: [...v.cuisines, { id: `cuisine-${v.cuisines.length + 1}`, name: 'New cuisine' }] })}>Add cuisine</Button>
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function FoodPage() {
  return (
    <>
      <PageHeader title="Food delivery" subtitle="Restaurants, orders, commission and delivery fees. Couriers are Rides drivers with Deliveries on. EcoCash only." />
      <SummaryCard />
      <RestaurantsCard />
      <OrdersCard />
      <SettingsCard />
    </>
  )
}
