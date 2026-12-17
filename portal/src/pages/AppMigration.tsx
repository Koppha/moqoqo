import { Fragment, useEffect, useState, type FormEvent } from 'react'
import {
  AI_MODEL_INFO, MIGRATION_CATEGORIES, USSD_CATEGORIES, type AiModelMode, type AppCampaign, type AppCampaignBody, type AppMigrationCustomer, type AppMigrationSettings,
  type AppNudge, type MigrationCategory, type NudgeChannel, type NudgeStatus, type PropensityBand, type UssdCategory,
} from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

// USSD → EcoCash App migration: who uses USSD and how likely they are to switch (personas, propensity), the nudges
// sent (offer, reminder, another service) on each channel, rewards against campaign budgets, digital adoption over
// time and the uplift against the holdout group. Offers, budgets and limits are placeholders until ETL confirms.

const BAND: Record<PropensityBand, { label: string; chip: string }> = {
  high: { label: 'High', chip: 'chip-ok' },
  medium: { label: 'Medium', chip: 'chip-suspended' },
  low: { label: 'Low', chip: 'chip-neutral' },
}
const CHANNEL: Record<NudgeChannel, string> = { inapp: 'In-app banner', push: 'Push', sms: 'SMS' }
const STATUS: Record<NudgeStatus, { label: string; chip: string }> = {
  open: { label: 'Open', chip: 'chip-suspended' },
  converted: { label: 'Done in the app', chip: 'chip-ok' },
  expired: { label: 'Expired', chip: 'chip-neutral' },
  replaced: { label: 'Followed up', chip: 'chip-neutral' },
}
const MODE: Record<AiModelMode, string> = { off: 'Off', shadow: 'Shadow (decides, sends nothing)', active: 'Active' }
const CATEGORY: Record<string, string> = {
  any: 'Any payment', send: 'Send money', bill: 'Bill payments', merchant: 'Pay merchants', airtime: 'Airtime and data', cashout: 'Cash out', topup: 'Add money (card)',
  cashin: 'Cash in', balance: 'Balance', other: 'Other',
}
const pct = (v: number | null) => (v === null ? '—' : `${v}%`)

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="kpi-foot muted">{hint}</div>}
    </div>
  )
}

function offerText(c: Pick<AppCampaign, 'offer' | 'cashback' | 'cashbackPct' | 'cashbackMax' | 'bundleLabel'>) {
  if (c.offer === 'cashback') return c.cashback > 0 ? `${formatMoney(c.cashback)} cashback` : `${c.cashbackPct}% cashback${c.cashbackMax > 0 ? ` up to ${formatMoney(c.cashbackMax)}` : ''}`
  if (c.offer === 'bundle') return `Free ${c.bundleLabel ?? 'bundle'}`
  if (c.offer === 'fee_waiver') return 'No fee'
  return 'No offer'
}

function SummaryCard({ version, onRun }: { version: number; onRun: () => void }) {
  const toast = useToast()
  const s = useAsync(() => api.appMigration.summary(), [version])
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    try {
      const r = await api.appMigration.run()
      toast.success(`Checked ${r.evaluated} customers; ${r.nudges} nudges.`)
      onRun()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Migration" actions={<WriteButton busy={busy} onClick={run}>Check now</WriteButton>}>
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => {
          const max = Math.max(1, ...d.adoption.map((w) => w.app + w.ussd))
          return (
            <>
              <div className="kpi-grid">
                <Kpi label="USSD customers" value={formatCount(d.customers.ussdUsers)} hint={`Mode: ${MODE[d.mode]} · v${d.version}`} />
                <Kpi label="Propensity" value={`${formatCount(d.customers.byBand.high)} high`} hint={`${formatCount(d.customers.byBand.medium)} medium · ${formatCount(d.customers.byBand.low)} low · ${formatCount(d.customers.holdout)} holdout`} />
                <Kpi label="Nudges (30 days)" value={formatCount(d.nudges.total)} hint={`${d.nudges.byChannel.inapp} in-app · ${d.nudges.byChannel.push} push · ${d.nudges.byChannel.sms} SMS${d.nudges.shadow ? ` · ${d.nudges.shadow} shadow` : ''}`} />
                <Kpi label="Done in the app" value={pct(d.nudges.conversionRate)} hint={`${formatCount(d.nudges.converted)} of ${formatCount(d.nudges.total)} · ${formatCount(d.nudges.opened)} opened`} />
                <Kpi label="Uplift vs holdout" value={d.uplift.points === null ? '—' : `${d.uplift.points > 0 ? '+' : ''}${d.uplift.points} pts`}
                  hint={`Paid in the app: nudged ${pct(d.uplift.treated.rate)} (${d.uplift.treated.customers}) · holdout ${pct(d.uplift.holdout.rate)} (${d.uplift.holdout.customers})`} />
                <Kpi label="Active wallets (30 days)" value={formatCount(d.activeWallets)} hint={`${formatCount(d.activeAppUsers)} paid in the app`} />
                <Kpi label="Rewards" value={formatMoney(d.rewards.spent)} hint={`${formatCount(d.rewards.count)} rewards · budgets ${formatMoney(d.rewards.budget)}`} />
              </div>
              <h3 className="panel-subtitle">Digital adoption (8 weeks)</h3>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 120, borderBottom: '1px solid var(--border, #ddd)' }} role="img"
                aria-label="Payments in the apps and USSD transactions per week">
                {d.adoption.map((w) => (
                  <div key={w.week} style={{ flex: 1, display: 'flex', flexDirection: 'column-reverse', height: '100%' }}
                    title={`Week of ${w.week}: ${w.app} in the app, ${w.ussd} by USSD (${pct(w.appShare)} in the app)`}>
                    <div style={{ height: `${(w.app / max) * 100}%`, background: 'var(--primary, #4f46e5)', borderRadius: '0 0 0 0' }} />
                    <div style={{ height: `${(w.ussd / max) * 100}%`, background: 'var(--muted, #9ca3af)', opacity: 0.6, borderRadius: '3px 3px 0 0' }} />
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, paddingTop: 4 }}>
                {d.adoption.map((w) => <div key={w.week} className="muted small" style={{ flex: 1 }}>{w.week.slice(5)}<br />{pct(w.appShare)}</div>)}
              </div>
              <p className="muted small">Blue: payments in the apps. Grey: USSD transactions reported by EcoCash's USSD platform. Below each week: the share done in the app.</p>
            </>
          )
        }}
      </ListState>
    </Card>
  )
}

const EMPTY_CAMPAIGN: AppCampaignBody = {
  name: '', enabled: true, category: 'bill', offer: 'cashback', cashback: 0, cashbackPct: 5, cashbackMax: 10, bundleCode: null, bundleLabel: null, bundleValue: 0,
  minAmount: 50, budget: 5000, perCustomer: 1, startsAt: new Date().toISOString(), endsAt: null,
}

function CampaignForm({ initial, id, onDone }: { initial: AppCampaignBody; id: string | null; onDone: () => void }) {
  const toast = useToast()
  const [v, setV] = useState<AppCampaignBody>(initial)
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof AppCampaignBody>(k: K, value: AppCampaignBody[K]) => setV({ ...v, [k]: value })
  const num = (k: keyof AppCampaignBody) => (e: { target: { value: string } }) => set(k, Number(e.target.value) as never)
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      if (id) await api.appMigration.saveCampaign(id, v)
      else await api.appMigration.createCampaign(v)
      toast.success('Campaign saved.')
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={save} noValidate>
      <div className="grid-2">
        <Field label="Name">{(p) => <input {...p} value={v.name} onChange={(e) => set('name', e.target.value)} />}</Field>
        <Field label="On">
          {(p) => <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => set('enabled', e.target.value === 'on')}><option value="on">On</option><option value="off">Off</option></select>}
        </Field>
        <Field label="For" hint="The transaction the customer does in the app.">
          {(p) => (
            <select {...p} value={v.category} onChange={(e) => set('category', e.target.value as MigrationCategory)}>
              {MIGRATION_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY[c]}</option>)}
            </select>
          )}
        </Field>
        <Field label="Offer">
          {(p) => (
            <select {...p} value={v.offer} onChange={(e) => set('offer', e.target.value as AppCampaignBody['offer'])}>
              <option value="cashback">Cashback</option><option value="fee_waiver">No fee</option><option value="bundle">Free bundle</option><option value="none">No offer (suggestion only)</option>
            </select>
          )}
        </Field>
        {v.offer === 'cashback' && (
          <>
            <Field label="Fixed cashback (M)" hint="0: use the percentage.">{(p) => <input {...p} type="number" min={0} value={v.cashback} onChange={num('cashback')} />}</Field>
            <Field label="Or % of the payment">{(p) => <input {...p} type="number" min={0} max={100} value={v.cashbackPct} onChange={num('cashbackPct')} />}</Field>
            <Field label="Up to (M)" hint="0: no cap.">{(p) => <input {...p} type="number" min={0} value={v.cashbackMax} onChange={num('cashbackMax')} />}</Field>
          </>
        )}
        {v.offer === 'bundle' && (
          <>
            <Field label="Price plan code" hint="From the bundle catalogue (placeholder codes start TBC-).">{(p) => <input {...p} value={v.bundleCode ?? ''} onChange={(e) => set('bundleCode', e.target.value || null)} />}</Field>
            <Field label="Bundle name">{(p) => <input {...p} value={v.bundleLabel ?? ''} onChange={(e) => set('bundleLabel', e.target.value || null)} />}</Field>
            <Field label="Its value (M)" hint="Counted against the budget.">{(p) => <input {...p} type="number" min={0} value={v.bundleValue} onChange={num('bundleValue')} />}</Field>
          </>
        )}
        <Field label="Smallest payment (M)">{(p) => <input {...p} type="number" min={0} value={v.minAmount} onChange={num('minAmount')} />}</Field>
        <Field label="Budget (M)">{(p) => <input {...p} type="number" min={0} value={v.budget} onChange={num('budget')} />}</Field>
        <Field label="Rewards per customer">{(p) => <input {...p} type="number" min={1} value={v.perCustomer} onChange={num('perCustomer')} />}</Field>
        <Field label="Ends" hint="Empty: no end.">
          {(p) => <input {...p} type="date" value={v.endsAt ? v.endsAt.slice(0, 10) : ''} onChange={(e) => set('endsAt', e.target.value ? new Date(`${e.target.value}T23:59:00+02:00`).toISOString() : null)} />}
        </Field>
      </div>
      <div className="dialog-foot"><WriteButton type="submit" variant="primary" busy={busy} disabled={v.name.trim().length < 2}>Save campaign</WriteButton></div>
    </form>
  )
}

function CampaignsCard({ version, onChanged }: { version: number; onChanged: () => void }) {
  const list = useAsync(() => api.appMigration.campaigns(), [version])
  const [open, setOpen] = useState<string | null>(null)
  return (
    <Card title="Campaigns (offers)" actions={<Button size="sm" onClick={() => setOpen(open === 'new' ? null : 'new')}>{open === 'new' ? 'Close' : 'New campaign'}</Button>}>
      <p className="muted small">Placeholders until ETL sets the offers. A nudge uses the campaign for the customer's usual USSD transaction (else "Any payment"), while it has budget and the customer hasn't had its rewards yet.</p>
      {open === 'new' && <CampaignForm initial={EMPTY_CAMPAIGN} id={null} onDone={() => { setOpen(null); list.reload(); onChanged() }} />}
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No campaigns">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Campaign</th><th scope="col">For</th><th scope="col">Offer</th><th scope="col" className="num">Nudges</th><th scope="col" className="num">Done in app</th><th scope="col" className="num">Spent / budget</th><th scope="col" /></tr></thead>
              <tbody>
                {d.map((c) => (
                  <Fragment key={c.id}>
                    <tr>
                      <td>{c.name}{!c.enabled && <span className="chip chip-neutral" style={{ marginLeft: 6 }}>off</span>}<div className="muted small">From {formatMoney(c.minAmount)} · {c.perCustomer} per customer{c.endsAt ? ` · ends ${formatMaseru(c.endsAt)}` : ''}</div></td>
                      <td>{CATEGORY[c.category]}</td>
                      <td>{offerText(c)}</td>
                      <td className="num">{formatCount(c.nudges)}</td>
                      <td className="num">{formatCount(c.conversions)}</td>
                      <td className="num">{formatMoney(c.spent)} / {formatMoney(c.budget)}</td>
                      <td><Button size="sm" onClick={() => setOpen(open === c.id ? null : c.id)} aria-expanded={open === c.id}>{open === c.id ? 'Close' : 'Edit'}</Button></td>
                    </tr>
                    {open === c.id && (
                      <tr><td colSpan={7}>
                        <CampaignForm id={c.id} onDone={() => { setOpen(null); list.reload(); onChanged() }}
                          initial={{ name: c.name, enabled: c.enabled, category: c.category, offer: c.offer, cashback: c.cashback, cashbackPct: c.cashbackPct, cashbackMax: c.cashbackMax,
                            bundleCode: c.bundleCode, bundleLabel: c.bundleLabel, bundleValue: c.bundleValue, minAmount: c.minAmount, budget: c.budget, perCustomer: c.perCustomer, startsAt: c.startsAt, endsAt: c.endsAt }} />
                      </td></tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>
    </Card>
  )
}

function NudgeRows({ items, showUser }: { items: AppNudge[]; showUser: boolean }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th scope="col">When</th>{showUser && <th scope="col">Customer</th>}<th scope="col">Nudge</th><th scope="col">Channel</th><th scope="col">Status</th><th scope="col">Reward</th></tr></thead>
        <tbody>
          {items.map((n) => (
            <tr key={n.id}>
              <td className="small">{formatMaseru(n.createdAt)}<div className="muted">{n.stage} · {n.trigger.replace('_', ' ')}</div></td>
              {showUser && <td>{n.user?.name ?? '—'}<div className="muted small">{n.user?.msisdn ? formatMsisdn(n.user.msisdn) : ''}{n.band ? ` · ${BAND[n.band].label} (${n.score})` : ''}</div></td>}
              <td>{n.title}{n.shadow && <span className="chip chip-neutral" style={{ marginLeft: 6 }}>shadow</span>}<div className="muted small">{n.body}</div></td>
              <td className="small">{CHANNEL[n.channel]}{n.openedAt && <div className="muted">opened</div>}</td>
              <td><span className={`chip ${STATUS[n.status].chip}`}>{STATUS[n.status].label}</span></td>
              <td className="small">{n.reward ? `${n.reward.offer === 'bundle' ? 'Bundle' : n.reward.offer === 'fee_waiver' ? 'No fee' : formatMoney(n.reward.amount)} · ${n.reward.status.replace('_', ' ')}` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function CustomerDetail({ id }: { id: string }) {
  const d = useAsync(() => api.appMigration.customer(id), [id])
  return (
    <ListState loading={d.loading} error={d.error} data={d.data} onRetry={d.reload} isEmpty={() => false} emptyTitle="">
      {(x: AppMigrationCustomer) => {
        const f = x.persona.features
        return (
          <div style={{ display: 'grid', gap: 16 }}>
            <div className="kpi-grid">
              <Kpi label="Propensity" value={`${BAND[x.persona.band].label} · ${x.persona.score}`} hint={x.persona.holdout ? 'Holdout: never nudged' : undefined} />
              <Kpi label="USSD" value={formatCount(f.ussdCount)} hint={`${formatMoney(f.ussdValue)} · usually ${f.topCategory ? CATEGORY[f.topCategory] : '—'}${f.topBiller ? ` (${f.topBiller})` : ''}`} />
              <Kpi label="In the app" value={formatCount(f.appPayments)} hint={`${formatMoney(f.appValue)} · last used ${f.lastAppUseDays === null ? 'never' : `${f.lastAppUseDays} days ago`}`} />
              <Kpi label="Phone" value={f.smartphone ? (f.platform === 'ios' ? 'iPhone' : f.platform === 'android' ? 'Android' : 'Smartphone') : 'USSD only'} hint={`${f.cashIns} cash-ins · ${f.cashOuts} cash-outs`} />
            </div>
            <div className="grid-2">
              <div>
                <h3 className="panel-subtitle">Why this score</h3>
                <ul className="small">{x.persona.reasons.map((r, i) => <li key={i}><strong>{r.points > 0 ? `+${r.points}` : r.points}</strong> {r.detail}</li>)}</ul>
              </div>
              <div>
                <h3 className="panel-subtitle">USSD use</h3>
                {x.ussd.length === 0 ? <p className="muted small">None reported.</p> : (
                  <ul className="small">{x.ussd.slice(0, 10).map((e) => <li key={e.id}>{formatMaseru(e.at)} · {CATEGORY[e.category]}{e.biller ? ` ${e.biller}` : ''}{e.amount ? ` · ${formatMoney(e.amount)}` : ''}{e.source === 'portal' ? ' (added in the portal)' : ''}</li>)}</ul>
                )}
              </div>
            </div>
            <div>
              <h3 className="panel-subtitle">Nudges</h3>
              {x.nudges.length === 0 ? <p className="muted small">None yet.</p> : <NudgeRows items={x.nudges} showUser={false} />}
            </div>
          </div>
        )
      }}
    </ListState>
  )
}

function CustomersCard({ version }: { version: number }) {
  const [band, setBand] = useState<PropensityBand | ''>('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<string | null>(null)
  const list = useAsync(() => api.appMigration.customers({ band, query: query.trim() || undefined, page }), [band, query, page, version])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Customers">
      <div className="filters">
        <input aria-label="Search customers" placeholder="Name or number" value={query} onChange={(e) => { setQuery(e.target.value); setPage(1) }} />
        <FilterChip id="mig-band" label="Propensity" value={band}
          options={(Object.keys(BAND) as PropensityBand[]).map((k) => ({ value: k, label: BAND[k].label, count: counts[`band:${k}`] ?? 0 }))}
          onChange={(v) => { setBand(v as PropensityBand | ''); setPage(1) }} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No USSD customers yet"
        emptyHint="They appear when EcoCash's USSD platform reports USSD use (or you add some below).">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Customer</th><th scope="col" className="num">USSD</th><th scope="col" className="num">In the app</th><th scope="col">Usually</th><th scope="col">Propensity</th><th scope="col" /></tr></thead>
                <tbody>
                  {d.items.map((p) => (
                    <Fragment key={p.user.id}>
                      <tr>
                        <td>{p.user.name}<div className="muted small">{p.user.msisdn ? formatMsisdn(p.user.msisdn) : ''}{p.holdout ? ' · holdout' : ''}</div></td>
                        <td className="num">{formatCount(p.features.ussdCount)}</td>
                        <td className="num">{formatCount(p.features.appPayments)}</td>
                        <td className="small">{p.features.topCategory ? CATEGORY[p.features.topCategory] : '—'}{p.features.topBiller ? ` · ${p.features.topBiller}` : ''}</td>
                        <td><span className={`chip ${BAND[p.band].chip}`}>{BAND[p.band].label} · {p.score}</span></td>
                        <td><Button size="sm" onClick={() => setOpen(open === p.user.id ? null : p.user.id)} aria-expanded={open === p.user.id}>{open === p.user.id ? 'Close' : 'Persona'}</Button></td>
                      </tr>
                      {open === p.user.id && <tr><td colSpan={6}><CustomerDetail id={p.user.id} /></td></tr>}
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

function NudgesCard({ version }: { version: number }) {
  const [status, setStatus] = useState<NudgeStatus | ''>('')
  const [channel, setChannel] = useState<NudgeChannel | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.appMigration.nudges({ status, channel, page }), [status, channel, page, version])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Nudges">
      <div className="filters">
        <FilterChip id="mig-status" label="Status" value={status}
          options={(Object.keys(STATUS) as NudgeStatus[]).map((k) => ({ value: k, label: STATUS[k].label, count: counts[`status:${k}`] ?? 0 }))}
          onChange={(v) => { setStatus(v as NudgeStatus | ''); setPage(1) }} allLabel="All" />
        <FilterChip id="mig-channel" label="Channel" value={channel}
          options={(Object.keys(CHANNEL) as NudgeChannel[]).map((k) => ({ value: k, label: CHANNEL[k], count: counts[`channel:${k}`] ?? 0 }))}
          onChange={(v) => { setChannel(v as NudgeChannel | ''); setPage(1) }} allLabel="All" />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No nudges yet">
        {(d) => (
          <>
            <NudgeRows items={d.items} showUser />
            <Pagination page={d.page} pageSize={d.pageSize} total={d.total} onPage={setPage} />
          </>
        )}
      </ListState>
    </Card>
  )
}

function AddUssdCard({ onAdded }: { onAdded: () => void }) {
  const toast = useToast()
  const [msisdn, setMsisdn] = useState('')
  const [category, setCategory] = useState<UssdCategory>('bill')
  const [biller, setBiller] = useState('LEC')
  const [amount, setAmount] = useState('200')
  const [busy, setBusy] = useState(false)
  const add = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const r = await api.appMigration.addUssd({ msisdn, category, biller: biller.trim() || null, amount: Number(amount) || 0 })
      toast.success(r.nudges ? 'Added; a nudge went out.' : 'Added; no nudge (see the customer\'s persona for why).')
      onAdded()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Add USSD use (to try it)">
      <p className="muted small">Until EcoCash's USSD platform posts USSD use to the server (POST /v1/hooks/ussd-events with the USSD_EVENTS_TOKEN secret), add a USSD transaction here to see the persona, the nudge and the reward.</p>
      <form onSubmit={add} noValidate>
        <div className="grid-2">
          <Field label="Customer's number">{(p) => <input {...p} value={msisdn} onChange={(e) => setMsisdn(e.target.value)} placeholder="+266 62 …" />}</Field>
          <Field label="USSD transaction">
            {(p) => <select {...p} value={category} onChange={(e) => setCategory(e.target.value as UssdCategory)}>{USSD_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY[c]}</option>)}</select>}
          </Field>
          <Field label="Biller" hint="For bill payments, e.g. LEC or WASCO.">{(p) => <input {...p} value={biller} onChange={(e) => setBiller(e.target.value)} />}</Field>
          <Field label="Amount (M)">{(p) => <input {...p} type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        </div>
        <div className="dialog-foot"><WriteButton type="submit" variant="primary" busy={busy} disabled={msisdn.trim().length < 5}>Add USSD use</WriteButton></div>
      </form>
    </Card>
  )
}

function SettingsCard({ onSaved }: { onSaved: () => void }) {
  const toast = useToast()
  const info = AI_MODEL_INFO.app_migration
  const loaded = useAsync(() => api.appMigration.settings(), [])
  const [v, setV] = useState<AppMigrationSettings | null>(null)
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
      setV(await api.appMigration.saveSettings({ mode: v.mode, params: v.params, note, linkBase: v.linkBase }))
      setNote('')
      toast.success('Settings saved (a new AI governance version).')
      onSaved()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title={`Settings · version ${v.version}`}>
      <p className="muted small">Placeholders until ETL confirms them. SMS and push nudges only reach customers who turned on "News and offers"; everyone else sees the in-app banner. Shadow decides and logs everything but sends nothing and pays no rewards.</p>
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Mode">
            {(p) => <select {...p} value={v.mode} onChange={(e) => setV({ ...v, mode: e.target.value as AiModelMode })}>{info.modes.map((m) => <option key={m} value={m}>{MODE[m]}</option>)}</select>}
          </Field>
          <Field label="SMS link address" hint="The server's public address; SMS nudges end with <address>/m/<code>. Empty: no link.">
            {(p) => <input {...p} value={v.linkBase} onChange={(e) => setV({ ...v, linkBase: e.target.value })} placeholder="https://…" />}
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
        <div className="dialog-foot"><WriteButton type="submit" variant="primary" busy={busy} disabled={note.trim().length < 3}>Save settings</WriteButton></div>
      </form>
    </Card>
  )
}

export function AppMigrationPage() {
  const [version, setVersion] = useState(0)
  const bump = () => setVersion((n) => n + 1)
  return (
    <>
      <PageHeader title="USSD to App migration" subtitle="Customers who use USSD, how likely they are to switch, the nudges and offers that move them to the EcoCash App, and the uplift against the holdout group." />
      <SummaryCard version={version} onRun={bump} />
      <CampaignsCard version={version} onChanged={bump} />
      <CustomersCard version={version} />
      <NudgesCard version={version} />
      <AddUssdCard onAdded={bump} />
      <SettingsCard onSaved={bump} />
    </>
  )
}
