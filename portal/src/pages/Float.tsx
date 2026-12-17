import { Fragment, useEffect, useState, type FormEvent } from 'react'
import { AI_MODEL_INFO, type AiModelMode, type FloatAgentDetail, type FloatForecast, type FloatRisk, type FloatSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

// Float Optimizer: every agent's float forecast (from their own history), who is about to run out, idle capital,
// alerts, per-agent overrides and the thresholds (a new AI governance version, audited). Suggestions only.

const RISK: Record<FloatRisk, { label: string; chip: string }> = {
  critical: { label: 'Critical', chip: 'chip-cancelled' },
  at_risk: { label: 'Running low', chip: 'chip-suspended' },
  idle: { label: 'Idle float', chip: 'chip-neutral' },
  healthy: { label: 'Healthy', chip: 'chip-ok' },
  no_history: { label: 'No history', chip: 'chip-neutral' },
}
const MODE: Record<AiModelMode, string> = { off: 'Off', shadow: 'Shadow (no alerts sent)', active: 'Active' }

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="kpi-foot muted">{hint}</div>}
    </div>
  )
}

const hoursText = (h: number | null) => (h === null ? '—' : h === 0 ? 'Now' : `~${h} h`)

function SummaryCard({ version }: { version: number }) {
  const s = useAsync(() => api.float.summary(), [version])
  return (
    <Card title="Network float">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <>
            <div className="kpi-grid">
              <Kpi label="Agents" value={formatCount(d.agents)} hint={`Mode: ${MODE[d.mode]}`} />
              <Kpi label="Float in the network" value={formatMoney(d.totalFloat)} />
              <Kpi label="At risk" value={formatCount(d.byRisk.critical + d.byRisk.at_risk)} hint={`${formatCount(d.byRisk.critical)} critical · ${formatCount(d.byRisk.at_risk)} running low`} />
              <Kpi label="Top-ups needed" value={formatMoney(d.shortfallNeeded)} hint="To bring every agent to today's target" />
              <Kpi label="Idle capital" value={formatMoney(d.idleCapital)} hint={`${formatCount(d.byRisk.idle)} agents with more than they need`} />
              <Kpi label="Alerts today" value={formatCount(d.alertsToday.shortfall + d.alertsToday.idle)} hint={`${d.alertsToday.shortfall} shortfall · ${d.alertsToday.idle} idle · ${d.alertsToday.target} targets`} />
            </div>
            {d.byArea.length > 0 && (
              <>
                <h3 className="panel-subtitle">By area</h3>
                <p className="muted small">From the agent's place on the map (Places). Agents without a place are grouped together.</p>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th scope="col">Area</th><th scope="col" className="num">Agents</th><th scope="col" className="num">Float</th><th scope="col" className="num">At risk</th><th scope="col" className="num">Idle</th></tr></thead>
                    <tbody>
                      {d.byArea.map((a) => (
                        <tr key={a.area}><td>{a.area}</td><td className="num">{formatCount(a.agents)}</td><td className="num">{formatMoney(a.float)}</td><td className="num">{formatCount(a.atRisk)}</td><td className="num">{formatMoney(a.idle)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <p className="muted small">Updated {formatMaseru(d.computedAt)}.</p>
          </>
        )}
      </ListState>
    </Card>
  )
}

/** The projected balance, hour by hour: bars, red below the minimum, a line at the target. */
function Projection({ f }: { f: FloatForecast }) {
  const max = Math.max(f.minFloat, f.target, ...f.hours.map((h) => h.balance), 1)
  const pct = (v: number) => `${Math.max(2, (Math.max(0, v) / max) * 100)}%`
  return (
    <div>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'flex-end', gap: 3, height: 140, padding: '0 2px', borderBottom: '1px solid var(--border, #ddd)' }}
        role="img" aria-label={`Projected float for the next ${f.hours.length} hours`}>
        <div title={`Target ${formatMoney(f.target)}`} style={{ position: 'absolute', left: 0, right: 0, bottom: pct(f.target), borderTop: '1px dashed currentColor', opacity: 0.4 }} />
        {f.hours.map((h) => (
          <div key={h.at} title={`${String(h.hour).padStart(2, '0')}:00 · ${h.net >= 0 ? '+' : '−'}${formatMoney(Math.abs(h.net))} → ${formatMoney(h.balance)}`}
            style={{ flex: 1, height: pct(h.balance), borderRadius: '3px 3px 0 0', background: h.balance < f.minFloat ? 'var(--danger, #dc2626)' : 'var(--primary, #4f46e5)', opacity: h.balance < f.minFloat ? 1 : 0.75 }} />
        ))}
      </div>
      <div style={{ display: 'flex', gap: 3, padding: '4px 2px 0' }}>
        {f.hours.map((h, i) => <div key={h.at} className="muted small" style={{ flex: 1 }}>{i % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}</div>)}
      </div>
      <p className="muted small">Dashed line: today's target. Red: below the minimum ({formatMoney(f.minFloat)}). Hover a bar for the hour's expected change.</p>
    </div>
  )
}

function AgentDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const toast = useToast()
  const d = useAsync(() => api.float.agent(id), [id])
  const [minFloat, setMinFloat] = useState('')
  const [alerts, setAlerts] = useState(true)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!d.data) return
    setMinFloat(d.data.settings.minFloat === null ? '' : String(d.data.settings.minFloat))
    setAlerts(d.data.settings.alertsEnabled)
  }, [d.data])
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      await api.float.setAgent(id, { minFloat: minFloat.trim() === '' ? null : Number(minFloat), alertsEnabled: alerts })
      toast.success('Agent settings saved.')
      d.reload()
      onChanged()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ListState loading={d.loading} error={d.error} data={d.data} onRetry={d.reload} isEmpty={() => false} emptyTitle="">
      {(x: FloatAgentDetail) => (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="kpi-grid">
            <Kpi label="Float now" value={formatMoney(x.forecast.balance)} />
            <Kpi label="Today's target" value={formatMoney(x.forecast.target)} hint={x.forecast.topUp > 0 ? `Top up ${formatMoney(x.forecast.topUp)}` : undefined} />
            <Kpi label="Reaches minimum" value={hoursText(x.forecast.hoursToMin)} hint={`Empty: ${hoursText(x.forecast.hoursToEmpty)}`} />
            <Kpi label="Idle" value={formatMoney(x.forecast.idle)} />
          </div>
          <Projection f={x.forecast} />
          <div className="grid-2">
            <div>
              <h3 className="panel-subtitle">Why</h3>
              <ul className="small">{x.forecast.factors.map((f, i) => <li key={i}><strong>{f.label}:</strong> {f.detail}</li>)}</ul>
            </div>
            <div>
              <h3 className="panel-subtitle">Suggestions</h3>
              {x.recommendations.length === 0 ? <p className="muted small">None.</p> : (
                <ul className="small">{x.recommendations.map((r, i) => <li key={i}><strong>{r.title}</strong> — {r.detail}</li>)}</ul>
              )}
            </div>
          </div>
          <div>
            <h3 className="panel-subtitle">Alerts (14 days)</h3>
            {x.alerts.length === 0 ? <p className="muted small">None.</p> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th scope="col">When</th><th scope="col">Alert</th><th scope="col">Sent on</th><th scope="col">Seen</th></tr></thead>
                  <tbody>
                    {x.alerts.map((a) => (
                      <tr key={a.id}>
                        <td className="small">{formatMaseru(a.createdAt)}</td>
                        <td>{a.title}{a.shadow && <span className="chip chip-neutral" style={{ marginLeft: 6 }}>shadow</span>}<div className="muted small">{a.body}</div></td>
                        <td className="small">{a.channels.length ? a.channels.join(', ') : '—'}</td>
                        <td className="small">{a.acknowledgedAt ? formatMaseru(a.acknowledgedAt) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <form onSubmit={save} noValidate>
            <h3 className="panel-subtitle">This agent</h3>
            <div className="grid-2">
              <Field label="Minimum float (M)" hint="Empty: the default from the settings below.">
                {(p) => <input {...p} type="number" min={0} value={minFloat} onChange={(e) => setMinFloat(e.target.value)} />}
              </Field>
              <Field label="Alerts to the agent">
                {(p) => (
                  <select {...p} value={alerts ? 'on' : 'off'} onChange={(e) => setAlerts(e.target.value === 'on')}>
                    <option value="on">On</option>
                    <option value="off">Off (forecast still shown)</option>
                  </select>
                )}
              </Field>
            </div>
            <div className="dialog-foot"><WriteButton type="submit" variant="primary" busy={busy}>Save for this agent</WriteButton></div>
          </form>
        </div>
      )}
    </ListState>
  )
}

function AgentsCard({ version, onChanged }: { version: number; onChanged: () => void }) {
  const [risk, setRisk] = useState<FloatRisk | ''>('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<string | null>(null)
  const list = useAsync(() => api.float.agents({ risk, query: query.trim() || undefined, page }), [risk, query, page, version])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Agents">
      <div className="filters">
        <input aria-label="Search agents" placeholder="Name, code, number or area" value={query} onChange={(e) => { setQuery(e.target.value); setPage(1) }} />
        <FilterChip id="float-risk" label="Risk" value={risk}
          options={(Object.keys(RISK) as FloatRisk[]).map((k) => ({ value: k, label: RISK[k].label, count: counts[`risk:${k}`] ?? 0 }))}
          onChange={(v) => { setRisk(v as FloatRisk | ''); setPage(1) }} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No agents here">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Agent</th><th scope="col">Area</th><th scope="col" className="num">Float</th><th scope="col" className="num">Target</th><th scope="col">Reaches minimum</th><th scope="col" className="num">Top up / idle</th><th scope="col">Risk</th><th scope="col" /></tr>
                </thead>
                <tbody>
                  {d.items.map((a) => (
                    <Fragment key={a.userId}>
                      <tr>
                        <td>{a.businessName ?? a.name}<div className="muted small">{a.code} · {a.msisdn ? formatMsisdn(a.msisdn) : ''}</div></td>
                        <td className="small">{a.area ?? '—'}</td>
                        <td className="num">{formatMoney(a.balance)}</td>
                        <td className="num">{formatMoney(a.target)}</td>
                        <td>{hoursText(a.hoursToMin)}</td>
                        <td className="num">{a.topUp > 0 ? <span className="text-danger">+{formatMoney(a.topUp)}</span> : a.idle > 0 ? `${formatMoney(a.idle)} idle` : '—'}</td>
                        <td><span className={`chip ${RISK[a.risk].chip}`}>{RISK[a.risk].label}</span></td>
                        <td><Button size="sm" onClick={() => setOpen(open === a.userId ? null : a.userId)} aria-expanded={open === a.userId}>{open === a.userId ? 'Close' : 'Forecast'}</Button></td>
                      </tr>
                      {open === a.userId && (
                        <tr key={`${a.userId}-detail`}><td colSpan={8}><AgentDetail id={a.userId} onChanged={() => { list.reload(); onChanged() }} /></td></tr>
                      )}
                    </Fragment>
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

function SettingsCard({ onSaved }: { onSaved: () => void }) {
  const toast = useToast()
  const info = AI_MODEL_INFO.float_optimizer
  const loaded = useAsync(() => api.float.settings(), [])
  const [v, setV] = useState<FloatSettings | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.float.saveSettings({ mode: v.mode, params: v.params, note }))
      setNote('')
      toast.success('Float Optimizer settings saved (a new AI governance version).')
      onSaved()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title={`Settings · version ${v.version}`}>
      <p className="muted small">Placeholders until ETL confirms them. The same settings are in AI governance, with their history. Shadow computes everything and sends no alerts.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Mode">
            {(p) => (
              <select {...p} value={v.mode} onChange={(e) => setV({ ...v, mode: e.target.value as AiModelMode })}>
                {info.modes.map((m) => <option key={m} value={m}>{MODE[m]}</option>)}
              </select>
            )}
          </Field>
          {Object.entries(info.params).map(([k, p]) => (
            <Field key={k} label={p.label} hint={p.hint}>
              {(fp) => <input {...fp} type="number" min={p.min} max={p.max} step={p.step ?? 1} value={v.params[k] ?? ''} onChange={(e) => setV({ ...v, params: { ...v.params, [k]: Number(e.target.value) } })} />}
            </Field>
          ))}
        </div>
        <Field label="Why are you changing it?" hint="Kept with the version in AI governance and the audit log.">
          {(p) => <input {...p} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy} disabled={note.trim().length < 3}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function FloatPage() {
  const [version, setVersion] = useState(0)
  const bump = () => setVersion((n) => n + 1)
  return (
    <>
      <PageHeader title="Float Optimizer" subtitle="Agents' float forecast from their own history: who runs out soon, idle capital, alerts and suggestions. Nothing moves money from here." />
      <SummaryCard version={version} />
      <AgentsCard version={version} onChanged={bump} />
      <SettingsCard onSaved={bump} />
    </>
  )
}
