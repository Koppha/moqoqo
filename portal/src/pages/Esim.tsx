import { useState, type FormEvent } from 'react'
import {
  ESIM_DESTINATION_TYPES,
  type AdminEsimDestination,
  type AdminEsimOrder,
  type AdminEsimPlan,
  type EsimDestinationBody,
  type EsimDestinationType,
  type EsimPlanBody,
  type EsimSettings,
} from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useAuth } from '../auth'
import { Dialog } from '../components/Dialog'
import { useToast } from '../components/Toast'
import { Button, Card, ErrorState, Loading, PageHeader, ReadOnlyNotice, WriteButton } from '../components/ui'
import { formatCount } from '../format'
import { useAsync } from '../useAsync'

const TYPE_LABEL: Record<EsimDestinationType, string> = { local: 'Country', regional: 'Region', global: 'Global' }
const m = (n: number) => `M${n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const data = (mb: number | null) => (mb === null ? 'Unlimited' : mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`)
const flag = (cc: string | null) => (cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '🌍')
const STATUS: Record<AdminEsimOrder['status'], [string, string]> = {
  ready: ['Not installed', 'chip-neutral'], active: ['Active', 'chip-ok'], used_up: ['Used up', 'chip-neutral'], expired: ['Expired', 'chip-neutral'], refunded: ['Refunded', 'chip-warn'],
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

/** Travel eSIM: destinations and plans (placeholder prices until the supplier's list), orders and refunds, settings. */
export function EsimPage() {
  const r = useAsync(() => api.esim.overview(), [])
  const [dest, setDest] = useState<{ id: string | null; body: EsimDestinationBody } | null>(null)
  const [plan, setPlan] = useState<{ destinationId: string; id: string | null; body: EsimPlanBody } | null>(null)
  const [refund, setRefund] = useState<AdminEsimOrder | null>(null)
  const [settings, setSettings] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  if (r.error) return <><PageHeader title="Travel eSIM" /><ErrorState error={r.error} onRetry={r.reload} /></>
  if (!r.data) return <><PageHeader title="Travel eSIM" /><Loading /></>
  const { kpis, destinations, orders, settings: s } = r.data

  return (
    <>
      <PageHeader title="Travel eSIM" subtitle="Prepaid data eSIMs for travel (travel.etl.co.ls). Customers pick a destination and a plan, pay from the wallet and install the eSIM from its QR code." />
      <Card title="Overview" actions={<Button onClick={() => setSettings(true)}>Settings</Button>}>
        <div className="kpi-grid">
          <Kpi label="eSIMs sold" value={formatCount(kpis.orders)} hint={`${formatCount(kpis.buyers)} customers`} />
          <Kpi label="Revenue" value={m(kpis.revenue)} />
          <Kpi label="Refunds" value={formatCount(kpis.refunds)} />
          <Kpi label="Supplier" value={s.supplierMode === 'mock' ? 'Mock (test)' : 'Live'} hint={s.enabled ? `Markup ${s.markupPercent}%` : 'Travel eSIM is off'} />
        </div>
        {kpis.topDestinations.length > 0 && (
          <p className="small">Top destinations: {kpis.topDestinations.map((d) => `${d.name} (${formatCount(d.orders)}, ${m(d.revenue)})`).join(' · ')}</p>
        )}
        <p className="muted small">
          The supplier isn't confirmed yet, so eSIMs come from a <strong>mock supplier</strong> that issues test QR codes that don't install anywhere. Plans and prices are
          placeholders (supplier codes TBC-…). South Africa, USA, UK, UAE and China start at M79.20 like travel.etl.co.ls.
        </p>
      </Card>
      <div style={{ height: 16 }} />

      <Card title="Destinations and plans" actions={<WriteButton variant="primary" onClick={() => setDest({ id: null, body: { name: '', countryCode: '', type: 'local', region: '', popular: false, enabled: true, sort: 50 } })}>New destination</WriteButton>}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Destination</th>
                <th scope="col">Type</th>
                <th scope="col" className="num">Plans</th>
                <th scope="col" className="num">From</th>
                <th scope="col">Status</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {destinations.map((d) => {
                const on = d.plans.filter((p) => p.enabled)
                return (
                  <DestinationRows key={d.id} d={d} expanded={open === d.id} onToggle={() => setOpen(open === d.id ? null : d.id)}
                    onEdit={() => setDest({ id: d.id, body: { name: d.name, countryCode: d.countryCode, type: d.type, region: d.region ?? '', image: d.image ?? '', popular: d.popular, enabled: d.enabled, sort: d.sort } })}
                    onNewPlan={() => setPlan({ destinationId: d.id, id: null, body: { name: '', dataMb: 1024, validityDays: 7, cost: 0, supplierCode: 'TBC-', enabled: true, sort: 10 } })}
                    onEditPlan={(p) => setPlan({ destinationId: d.id, id: p.id, body: { name: p.name, dataMb: p.dataMb, validityDays: p.validityDays, cost: p.cost, supplierCode: p.supplierCode, enabled: p.enabled, sort: p.sort } })}
                    from={on.length ? Math.min(...on.map((p) => p.price)) : null} />
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>
      <div style={{ height: 16 }} />

      <Card title="Orders (latest 200)">
        {orders.length === 0 ? <p className="muted">No eSIMs sold yet.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Customer</th>
                  <th scope="col">eSIM</th>
                  <th scope="col" className="num">Amount</th>
                  <th scope="col">ICCID</th>
                  <th scope="col">Status</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id}>
                    <td className="small">{new Date(o.createdAt).toLocaleString()}<div className="muted mono">{o.reference}</div></td>
                    <td>{o.user.name}<div className="muted small mono">{o.user.msisdn}</div></td>
                    <td>{flag(o.countryCode)} {o.destinationName}<div className="muted small">{o.planName}{o.topUpOf ? ' · top-up' : ''}</div></td>
                    <td className="num">{m(o.amount)}</td>
                    <td className="mono small">{o.iccid}</td>
                    <td>
                      <span className={`chip ${STATUS[o.status][1]}`}>{STATUS[o.status][0]}</span>
                      {o.usage && o.status !== 'refunded' && <div className="muted small">{data(o.usage.usedMb)} used{o.usage.remainingMb !== null ? ` · ${data(o.usage.remainingMb)} left` : ''}</div>}
                      {o.refundReason && <div className="muted small">{o.refundReason} ({o.refundedBy})</div>}
                    </td>
                    <td>{o.status !== 'refunded' && <WriteButton size="sm" variant="ghost" onClick={() => setRefund(o)}>Refund</WriteButton>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {dest && <DestinationEditor id={dest.id} initial={dest.body} onClose={() => setDest(null)} onSaved={() => { setDest(null); r.reload() }} />}
      {plan && <PlanEditor {...plan} markup={s.markupPercent} onClose={() => setPlan(null)} onSaved={() => { setPlan(null); r.reload() }} />}
      {refund && <RefundDialog order={refund} onClose={() => setRefund(null)} onDone={() => { setRefund(null); r.reload() }} />}
      {settings && <SettingsDialog initial={s} onClose={() => setSettings(false)} onSaved={() => { setSettings(false); r.reload() }} />}
    </>
  )
}

function DestinationRows({ d, expanded, onToggle, onEdit, onNewPlan, onEditPlan, from }: {
  d: AdminEsimDestination; expanded: boolean; onToggle: () => void; onEdit: () => void; onNewPlan: () => void; onEditPlan: (p: AdminEsimPlan) => void; from: number | null
}) {
  return (
    <>
      <tr>
        <td><strong>{flag(d.countryCode)} {d.name}</strong>{d.popular && <span className="chip chip-ok" style={{ marginLeft: 8 }}>Popular</span>}<div className="muted small">{d.region ?? ''}</div></td>
        <td>{TYPE_LABEL[d.type]}</td>
        <td className="num">{d.plans.length}</td>
        <td className="num">{from === null ? '—' : m(from)}</td>
        <td><span className={`chip ${d.enabled ? 'chip-ok' : 'chip-neutral'}`}>{d.enabled ? 'On' : 'Off'}</span></td>
        <td>
          <span className="row-gap">
            <Button size="sm" onClick={onToggle} aria-expanded={expanded}>{expanded ? 'Hide plans' : 'Plans'}</Button>
            <Button size="sm" variant="ghost" onClick={onEdit}>Edit</Button>
          </span>
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={6}>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Plan</th><th scope="col">Data</th><th scope="col" className="num">Days</th><th scope="col" className="num">Supplier price</th>
                  <th scope="col" className="num">Customer price</th><th scope="col">Supplier code</th><th scope="col" className="num">Sold</th><th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {d.plans.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name} {!p.enabled && <span className="chip chip-neutral">Off</span>}</td>
                    <td>{data(p.dataMb)}</td>
                    <td className="num">{p.validityDays}</td>
                    <td className="num">{m(p.cost)}</td>
                    <td className="num"><strong>{m(p.price)}</strong></td>
                    <td className="mono small">{p.supplierCode}{p.supplierCode.startsWith('TBC-') && <div className="muted">placeholder</div>}</td>
                    <td className="num">{formatCount(p.orders)}</td>
                    <td><Button size="sm" variant="ghost" onClick={() => onEditPlan(p)}>Edit</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <WriteButton size="sm" onClick={onNewPlan}>Add plan</WriteButton>
          </td>
        </tr>
      )}
    </>
  )
}

function useSave(onSaved: () => void) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      toast.success(done)
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

function DestinationEditor({ id, initial, onClose, onSaved }: { id: string | null; initial: EsimDestinationBody; onClose: () => void; onSaved: () => void }) {
  const { canWrite } = useAuth()
  const [v, setV] = useState(initial)
  const { busy, error, run } = useSave(onSaved)
  const set = <K extends keyof EsimDestinationBody>(k: K, value: EsimDestinationBody[K]) => setV((x) => ({ ...x, [k]: value }))
  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(() => (id ? api.esim.updateDestination(id, v) : api.esim.createDestination(v)), 'Destination saved.')
  }
  const remove = () => {
    if (id && window.confirm(`Delete ${initial.name} and all its plans? eSIMs already sold keep working.`)) void run(() => api.esim.removeDestination(id), 'Destination deleted.')
  }
  return (
    <Dialog title={id ? `Edit ${initial.name}` : 'New destination'} onClose={onClose} variant="panel"
      footer={<>{id && <WriteButton variant="danger" onClick={remove}>Delete</WriteButton>}<Button onClick={onClose}>Cancel</Button><WriteButton type="submit" form="esim-dest" variant="primary" busy={busy}>Save</WriteButton></>}>
      {!canWrite && <ReadOnlyNotice />}
      <form id="esim-dest" onSubmit={save} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Destination</legend>
          <div className="grid-2">
            <label className="field"><span className="field-label">Name</span><input maxLength={60} value={v.name} onChange={(e) => set('name', e.target.value)} placeholder="South Africa" /></label>
            <label className="field"><span className="field-label">Type</span>
              <select value={v.type} onChange={(e) => set('type', e.target.value as EsimDestinationType)}>
                {ESIM_DESTINATION_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
              </select>
            </label>
            {v.type === 'local' && <label className="field"><span className="field-label">Country code (2 letters)</span><input maxLength={2} value={v.countryCode ?? ''} onChange={(e) => set('countryCode', e.target.value.toUpperCase())} placeholder="ZA" /></label>}
            <label className="field"><span className="field-label">Region</span><input maxLength={40} value={v.region ?? ''} onChange={(e) => set('region', e.target.value)} placeholder="Africa" /></label>
            <label className="field"><span className="field-label">Picture link (https, optional)</span><input maxLength={500} value={v.image ?? ''} onChange={(e) => set('image', e.target.value)} /></label>
            <label className="field"><span className="field-label">Order (lower first)</span><input type="number" value={v.sort ?? 0} onChange={(e) => set('sort', Number(e.target.value) || 0)} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={!!v.popular} onChange={(e) => set('popular', e.target.checked)} /> Show under Popular</label>{' '}
          <label className="check"><input type="checkbox" checked={v.enabled} onChange={(e) => set('enabled', e.target.checked)} /> On</label>
          {error && <p className="field-error" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>
  )
}

function PlanEditor({ destinationId, id, body, markup, onClose, onSaved }: { destinationId: string; id: string | null; body: EsimPlanBody; markup: number; onClose: () => void; onSaved: () => void }) {
  const { canWrite } = useAuth()
  const [v, setV] = useState(body)
  const { busy, error, run } = useSave(onSaved)
  const set = <K extends keyof EsimPlanBody>(k: K, value: EsimPlanBody[K]) => setV((x) => ({ ...x, [k]: value }))
  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(() => (id ? api.esim.updatePlan(id, v) : api.esim.createPlan(destinationId, v)), 'Plan saved.')
  }
  const remove = () => {
    if (id && window.confirm(`Delete the plan ${body.name}? eSIMs already sold keep working.`)) void run(() => api.esim.removePlan(id), 'Plan deleted.')
  }
  return (
    <Dialog title={id ? `Edit plan ${body.name}` : 'New plan'} onClose={onClose} variant="panel"
      footer={<>{id && <WriteButton variant="danger" onClick={remove}>Delete</WriteButton>}<Button onClick={onClose}>Cancel</Button><WriteButton type="submit" form="esim-plan" variant="primary" busy={busy}>Save</WriteButton></>}>
      {!canWrite && <ReadOnlyNotice />}
      <form id="esim-plan" onSubmit={save} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Plan</legend>
          <div className="grid-2">
            <label className="field"><span className="field-label">Plan name</span><input maxLength={60} value={v.name} onChange={(e) => set('name', e.target.value)} placeholder="3 GB · 15 days" /></label>
            <label className="field"><span className="field-label">Data in MB (1 GB = 1024)</span>
              <input type="number" min={1} disabled={v.dataMb === null} value={v.dataMb ?? ''} onChange={(e) => set('dataMb', Math.round(Number(e.target.value)) || 1)} />
            </label>
            <label className="field"><span className="field-label">Valid for (days)</span><input type="number" min={1} max={365} value={v.validityDays} onChange={(e) => set('validityDays', Math.round(Number(e.target.value)) || 1)} /></label>
            <label className="field"><span className="field-label">Supplier price (M)</span><input type="number" min={0} step="0.01" value={v.cost || ''} onChange={(e) => set('cost', Number(e.target.value) || 0)} /></label>
            <label className="field"><span className="field-label">Supplier plan code</span><input maxLength={80} value={v.supplierCode} onChange={(e) => set('supplierCode', e.target.value)} /></label>
            <label className="field"><span className="field-label">Order (lower first)</span><input type="number" value={v.sort ?? 0} onChange={(e) => set('sort', Number(e.target.value) || 0)} /></label>
          </div>
          <p className="muted small field-hint">Customers pay {m(Math.round(v.cost * (1 + markup / 100) * 100) / 100)} (supplier price + {markup}% markup).</p>
          <label className="check"><input type="checkbox" checked={v.dataMb === null} onChange={(e) => set('dataMb', e.target.checked ? null : 1024)} /> Unlimited data</label>{' '}
          <label className="check"><input type="checkbox" checked={v.enabled} onChange={(e) => set('enabled', e.target.checked)} /> On</label>
          {error && <p className="field-error" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>
  )
}

function RefundDialog({ order, onClose, onDone }: { order: AdminEsimOrder; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('')
  const { busy, error, run } = useSave(onDone)
  return (
    <Dialog title={`Refund ${order.reference}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><WriteButton variant="danger" busy={busy} disabled={reason.trim().length < 3}
        onClick={() => void run(() => api.esim.refund(order.id, reason), `${m(order.amount)} returned to ${order.user.name}.`)}>Refund {m(order.amount)}</WriteButton></>}>
      <p>{order.user.name} · {order.destinationName} · {order.planName}</p>
      <p className="muted small">Only an eSIM that isn't installed yet can be refunded, or a top-up whose data hasn't been used. The customer is told; the refund is in the audit log.</p>
      <label className="field"><span className="field-label">Reason</span><input maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Trip cancelled" /></label>
      {error && <p className="field-error" role="alert">{error}</p>}
    </Dialog>
  )
}

function SettingsDialog({ initial, onClose, onSaved }: { initial: EsimSettings; onClose: () => void; onSaved: () => void }) {
  const { canWrite } = useAuth()
  const [v, setV] = useState(initial)
  const { busy, error, run } = useSave(onSaved)
  const sup = (k: keyof EsimSettings['support'], value: string) => setV((x) => ({ ...x, support: { ...x.support, [k]: value } }))
  return (
    <Dialog title="Travel eSIM settings" onClose={onClose} variant="panel"
      footer={<><Button onClick={onClose}>Cancel</Button><WriteButton type="submit" form="esim-settings" variant="primary" busy={busy}>Save</WriteButton></>}>
      {!canWrite && <ReadOnlyNotice />}
      <form id="esim-settings" onSubmit={(e) => { e.preventDefault(); void run(() => api.esim.saveSettings(v), 'Settings saved.') }} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Settings</legend>
          <label className="check"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Travel eSIM is open in the app</label>
          <div className="grid-2">
            <label className="field"><span className="field-label">Supplier</span>
              <select value={v.supplierMode} onChange={(e) => setV({ ...v, supplierMode: e.target.value as EsimSettings['supplierMode'] })}>
                <option value="mock">Mock (test eSIMs, no supplier)</option>
                <option value="live">Live supplier (not connected yet: orders are refused)</option>
              </select>
            </label>
            <label className="field"><span className="field-label">Markup on supplier prices (%)</span><input type="number" min={0} max={200} step="0.5" value={v.markupPercent} onChange={(e) => setV({ ...v, markupPercent: Number(e.target.value) || 0 })} /></label>
            <label className="field"><span className="field-label">Support WhatsApp</span><input value={v.support.whatsapp} onChange={(e) => sup('whatsapp', e.target.value)} /></label>
            <label className="field"><span className="field-label">Support phone</span><input value={v.support.phone} onChange={(e) => sup('phone', e.target.value)} /></label>
            <label className="field"><span className="field-label">Support email</span><input type="email" value={v.support.email} onChange={(e) => sup('email', e.target.value)} /></label>
          </div>
          {error && <p className="field-error" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>
  )
}
