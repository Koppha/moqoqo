import { useEffect, useState, type FormEvent } from 'react'
import { LOW_FUNDS_WARN_CHOICES, STOP_ORDER_FREQUENCIES, STOP_ORDER_KINDS, type StopOrderFrequency, type StopOrderKind, type StopOrderSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useToast } from '../components/Toast'
import { Card, Field, ListState, PageHeader, WriteButton } from '../components/ui'
import { formatCount, formatMoney } from '../format'
import { useAsync } from '../useAsync'

const KIND: Record<StopOrderKind, string> = {
  bill: 'Bills (saved accounts)',
  send: 'Sending money to a saved person',
  airtime: 'Airtime for a number',
  bundle: 'Bundles (from the bundle catalogue)',
  merchant: 'Paying a merchant',
}
const FREQUENCY: Record<StopOrderFrequency, string> = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  )
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check" style={{ display: 'flex', marginBottom: 6 }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
    </label>
  )
}

/** Stop orders (auto payments): what customers can set to pay by itself, the limits, and the low funds warning. */
export function StopOrdersPage() {
  const toast = useToast()
  const summary = useAsync(() => api.stopOrders.summary(), [])
  const loaded = useAsync(() => api.stopOrders.settings(), [])
  const [v, setV] = useState<StopOrderSettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!v) return
    setBusy(true)
    try {
      setV(await api.stopOrders.saveSettings(v))
      toast.success('Stop order settings saved.')
      summary.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeader title="Stop orders" subtitle="Payments customers set to go by themselves: bills, people, airtime, bundles and merchants, daily, weekly or monthly." />
      <Card title="Now">
        <ListState loading={summary.loading} error={summary.error} data={summary.data} onRetry={summary.reload} isEmpty={() => false} emptyTitle="">
          {(d) => (
            <>
              <div className="kpi-grid">
                <Kpi label="Active" value={formatCount(d.active)} />
                <Kpi label="Paused" value={formatCount(d.paused)} />
                <Kpi label="Paid, 30 days" value={formatCount(d.paid30d)} />
                <Kpi label="Missed, 30 days" value={formatCount(d.failed30d)} />
                <Kpi label="Amount paid, 30 days" value={formatMoney(d.amount30d)} />
              </div>
              <p className="muted small">{STOP_ORDER_KINDS.map((k) => `${KIND[k]}: ${formatCount(d.byKind[k])}`).join(' · ')}</p>
            </>
          )}
        </ListState>
      </Card>

      <Card title="Settings">
        {!v ? (
          <p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p>
        ) : (
          <form onSubmit={save} noValidate>
            <div className="grid-2">
              <Field label="New stop orders in the app" hint="Turning off stops new ones. Stop orders already set up keep paying until the customer cancels them.">
                {(p) => (
                  <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                )}
              </Field>
              <Field label="Most stop orders per customer">{(p) => <input {...p} type="number" min={1} value={v.maxActive} onChange={(e) => setV({ ...v, maxActive: Number(e.target.value) })} />}</Field>
              <Field label="Largest amount each time (M)">{(p) => <input {...p} type="number" min={1} value={v.maxAmount} onChange={(e) => setV({ ...v, maxAmount: Number(e.target.value) })} />}</Field>
            </div>
            <h3 className="panel-subtitle">Low funds warnings (default)</h3>
            <p className="muted small">When the wallet won’t cover what is due, the customer is told how much to top up. New stop orders start with these; each customer can change them for each stop order.</p>
            {LOW_FUNDS_WARN_CHOICES.map((d) => (
              <Check key={d} label={d === 1 ? '1 day before' : d === 7 ? '1 week before' : d === 14 ? '2 weeks before' : `${d} days before`}
                checked={v.lowFundsWarnDays.includes(d)}
                onChange={(on) => setV({ ...v, lowFundsWarnDays: on ? [...v.lowFundsWarnDays, d].sort((a, b) => b - a) : v.lowFundsWarnDays.filter((x) => x !== d) })} />
            ))}
            <h3 className="panel-subtitle">What customers can pay</h3>
            {STOP_ORDER_KINDS.map((k) => <Check key={k} label={KIND[k]} checked={v.kinds[k]} onChange={(on) => setV({ ...v, kinds: { ...v.kinds, [k]: on } })} />)}
            <h3 className="panel-subtitle">How often</h3>
            {STOP_ORDER_FREQUENCIES.map((f) => <Check key={f} label={FREQUENCY[f]} checked={v.frequencies[f]} onChange={(on) => setV({ ...v, frequencies: { ...v.frequencies, [f]: on } })} />)}
            <div className="dialog-foot">
              <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
            </div>
          </form>
        )}
      </Card>
    </>
  )
}
