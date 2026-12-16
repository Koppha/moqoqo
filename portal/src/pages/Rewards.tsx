import { useEffect, useState, type FormEvent } from 'react'
import type { AdminUser, LocalizedText, LoyaltyEarnKind, LoyaltyMilestone, LoyaltyReward, LoyaltySettings, LoyaltyTier, ReferralReward, ReferralSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

const EARN: Record<LoyaltyEarnKind, string> = {
  merchant: 'Merchant payments',
  tap: 'Tap to pay',
  qr: 'QR payments',
  bill: 'Bills',
  service: 'Airtime, bundles and services',
  ecosure: 'EcoSure premiums',
  send: 'Sending money',
}
const MILESTONE: Record<LoyaltyMilestone, string> = {
  first_ecosure: 'First EcoSure cover',
  loan_on_time: 'Loan repaid on time',
  active_month: 'Active month (5+ payments)',
}

function Text2({ label, value, onChange }: { label: string; value: LocalizedText; onChange: (v: LocalizedText) => void }) {
  return (
    <div className="grid-2">
      <Field label={`${label} (English)`}>{(p) => <input {...p} value={value.en} onChange={(e) => onChange({ ...value, en: e.target.value })} />}</Field>
      <Field label={`${label} (Sesotho)`}>{(p) => <input {...p} lang="st" value={value.st} onChange={(e) => onChange({ ...value, st: e.target.value })} />}</Field>
    </div>
  )
}

function Num({ label, value, onChange, step = 1, min = 0, hint }: { label: string; value: number; onChange: (n: number) => void; step?: number; min?: number; hint?: string }) {
  return <Field label={label} hint={hint}>{(p) => <input {...p} type="number" min={min} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />}</Field>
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
  const s = useAsync(() => api.loyalty.summary(), [])
  return (
    <Card title="Programme">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <>
            <div className="kpi-grid">
              <Kpi label="Members with points" value={formatCount(d.members)} />
              <Kpi label="Points outstanding" value={formatCount(d.pointsOutstanding)} />
              <Kpi label="Liability" value={formatMoney(d.liability)} hint="If every point were taken as cash" />
              <Kpi label="Earned, 30 days" value={formatCount(d.earned30d)} />
              <Kpi label="Redeemed, 30 days" value={formatCount(d.redeemed30d)} />
            </div>
            <p className="muted small">{d.byTier.map((t) => `${t.name}: ${formatCount(t.members)}`).join(' · ')}</p>
          </>
        )}
      </ListState>
    </Card>
  )
}

/** Earning rates, milestones, tiers, rewards and expiry. All values are placeholders until ETL sets the programme. */
function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.loyalty.settings(), [])
  const [v, setV] = useState<LoyaltySettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const setTier = (i: number, t: LoyaltyTier) => setV({ ...v, tiers: v.tiers.map((x, j) => (j === i ? t : x)) })
  const setReward = (i: number, r: LoyaltyReward) => setV({ ...v, rewards: v.rewards.map((x, j) => (j === i ? r : x)) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.loyalty.saveSettings(v))
      toast.success('Rewards settings saved. New rates apply to the next payment.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Settings">
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Rewards in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Num label="Points expire after (months)" hint="0 = never" value={v.expiryMonths} onChange={(expiryMonths) => setV({ ...v, expiryMonths })} />
          <Num label="Smallest payment that earns (M)" value={v.minPayment} step={0.5} onChange={(minPayment) => setV({ ...v, minPayment })} />
          <Num label="Most points a day from sending money" value={v.sendDailyCap} onChange={(sendDailyCap) => setV({ ...v, sendDailyCap })} />
        </div>

        <h3 className="panel-subtitle">Points per M1 paid</h3>
        <div className="grid-2">
          {(Object.keys(EARN) as LoyaltyEarnKind[]).map((k) => (
            <Num key={k} label={EARN[k]} step={0.1} value={v.rates[k]} onChange={(n) => setV({ ...v, rates: { ...v.rates, [k]: n } })} />
          ))}
        </div>

        <h3 className="panel-subtitle">Milestone points (0 = off)</h3>
        <div className="grid-2">
          {(Object.keys(MILESTONE) as LoyaltyMilestone[]).map((k) => (
            <Num key={k} label={MILESTONE[k]} value={v.milestones[k]} onChange={(n) => setV({ ...v, milestones: { ...v.milestones, [k]: n } })} />
          ))}
        </div>

        <h3 className="panel-subtitle">Tiers</h3>
        <p className="muted small">A tier is reached by points earned in the last 12 months. The first tier must start at 0.</p>
        {v.tiers.map((t, i) => (
          <div key={i} className="card card-inset" style={{ marginBottom: 12 }}>
            <div className="grid-2">
              <Field label="Key">{(f) => <input {...f} value={t.key} onChange={(e) => setTier(i, { ...t, key: e.target.value.toLowerCase() })} />}</Field>
              <Num label="Points needed (12 months)" value={t.minPoints} onChange={(minPoints) => setTier(i, { ...t, minPoints })} />
              <Num label="Extra points (%)" value={t.boostPercent} onChange={(boostPercent) => setTier(i, { ...t, boostPercent })} />
            </div>
            <Text2 label="Name" value={t.name} onChange={(name) => setTier(i, { ...t, name })} />
            {i > 0 && <Button size="sm" variant="danger" onClick={() => setV({ ...v, tiers: v.tiers.filter((_, j) => j !== i) })}>Remove tier</Button>}
          </div>
        ))}
        <Button size="sm" onClick={() => setV({ ...v, tiers: [...v.tiers, { key: `tier${v.tiers.length + 1}`, name: { en: 'New tier', st: '' }, minPoints: (v.tiers.at(-1)?.minPoints ?? 0) + 1000, boostPercent: 0 }] })}>Add tier</Button>

        <h3 className="panel-subtitle">Rewards</h3>
        {v.rewards.map((r, i) => (
          <div key={i} className="card card-inset" style={{ marginBottom: 12 }}>
            <div className="grid-2">
              <Field label="Kind">
                {(f) => (
                  <select {...f} value={r.kind} onChange={(e) => setReward(i, { ...r, kind: e.target.value as LoyaltyReward['kind'] })}>
                    <option value="cash">Cash into the wallet</option>
                    <option value="airtime">Airtime</option>
                    <option value="bundle">Data bundle</option>
                  </select>
                )}
              </Field>
              <Num label="Points" min={1} value={r.points} onChange={(points) => setReward(i, { ...r, points })} />
              {r.kind === 'bundle'
                ? <Field label="Price plan code" hint="A bundle in Bundles (the bundle catalogue)">{(f) => <input {...f} value={r.bundleCode ?? ''} onChange={(e) => setReward(i, { ...r, bundleCode: e.target.value.trim() })} />}</Field>
                : <Num label="Amount (M)" min={1} value={r.amount ?? 0} onChange={(amount) => setReward(i, { ...r, amount })} />}
            </div>
            <Text2 label="Name" value={r.name} onChange={(name) => setReward(i, { ...r, name })} />
            <Button size="sm" variant="danger" onClick={() => setV({ ...v, rewards: v.rewards.filter((_, j) => j !== i) })}>Remove reward</Button>
          </div>
        ))}
        <Button size="sm" onClick={() => setV({ ...v, rewards: [...v.rewards, { id: `reward-${Date.now().toString(36)}`, kind: 'cash', name: { en: 'M5 cash', st: '' }, points: 500, amount: 5 }] })}>Add reward</Button>

        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

function RewardInput({ label, value, onChange }: { label: string; value: ReferralReward; onChange: (r: ReferralReward) => void }) {
  return (
    <div className="grid-2">
      <Field label={`${label}: reward`}>
        {(f) => (
          <select {...f} value={value.kind} onChange={(e) => onChange({ ...value, kind: e.target.value as ReferralReward['kind'] })}>
            <option value="points">Points</option>
            <option value="cash">Cash back into the wallet</option>
          </select>
        )}
      </Field>
      <Num label={value.kind === 'cash' ? `${label}: amount (M)` : `${label}: points`} hint="0 = nothing" step={value.kind === 'cash' ? 0.5 : 10} value={value.amount} onChange={(amount) => onChange({ ...value, amount })} />
    </div>
  )
}

/** Share & earn: customers share their code; when a friend joins (and pays), both are rewarded in points or cash. */
function ReferralCard() {
  const toast = useToast()
  const summary = useAsync(() => api.loyalty.referralSummary(), [])
  const loaded = useAsync(() => api.loyalty.referralSettings(), [])
  const [v, setV] = useState<ReferralSettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!v) return
    setBusy(true)
    try {
      setV(await api.loyalty.saveReferralSettings(v))
      toast.success('Share & earn saved. It applies to the next friend who qualifies.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Share & earn">
      <p className="muted small">Customers share their code from the app. When a friend joins with it (or through an SMS invite) and qualifies, the customer and the friend each get a reward, in points or cash back. Cash is paid by ETL into the wallet.</p>
      <ListState loading={summary.loading} error={summary.error} data={summary.data} onRetry={summary.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <>
            <div className="kpi-grid">
              <Kpi label="Friends brought" value={formatCount(d.total)} hint={`${formatCount(d.last30d)} in 30 days`} />
              <Kpi label="Waiting to qualify" value={formatCount(d.pending)} />
              <Kpi label="Rewarded" value={formatCount(d.rewarded)} />
              <Kpi label="Points given" value={formatCount(d.pointsGiven)} />
              <Kpi label="Cash given" value={formatMoney(d.cashGiven)} />
            </div>
            {d.top.length > 0 && (
              <p className="muted small">Top sharers: {d.top.slice(0, 5).map((x) => `${x.user.name} (${formatCount(x.rewarded)} of ${formatCount(x.total)})`).join(' · ')}</p>
            )}
          </>
        )}
      </ListState>
      {!v ? (
        <p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p>
      ) : (
        <form onSubmit={save} noValidate>
          <div className="grid-2">
            <Field label="Share & earn in the app">
              {(p) => (
                <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                  <option value="on">On</option>
                  <option value="off">Off</option>
                </select>
              )}
            </Field>
            <Field label="Rewarded when the friend">
              {(p) => (
                <select {...p} value={v.trigger} onChange={(e) => setV({ ...v, trigger: e.target.value as ReferralSettings['trigger'] })}>
                  <option value="first_payment">Makes a first payment</option>
                  <option value="join">Joins</option>
                </select>
              )}
            </Field>
            {v.trigger === 'first_payment' && <Num label="Smallest first payment (M)" step={0.5} value={v.minPayment} onChange={(minPayment) => setV({ ...v, minPayment })} />}
            <Num label="Days a new customer has to enter a code" min={1} value={v.claimDays} onChange={(claimDays) => setV({ ...v, claimDays })} />
            <Num label="Rewarded friends per customer a month" hint="0 = no limit" value={v.monthlyCap} onChange={(monthlyCap) => setV({ ...v, monthlyCap })} />
          </div>
          <RewardInput label="Customer who shared" value={v.referrer} onChange={(referrer) => setV({ ...v, referrer })} />
          <RewardInput label="Friend who joined" value={v.friend} onChange={(friend) => setV({ ...v, friend })} />
          <div className="grid-2">
            <Field label="Message shared (English)" hint="{code} is the customer’s code; {link} is the share link in Settings › Contact us & share the app">
              {(p) => <textarea {...p} rows={3} value={v.message.en} onChange={(e) => setV({ ...v, message: { ...v.message, en: e.target.value } })} />}
            </Field>
            <Field label="Message shared (Sesotho)">
              {(p) => <textarea {...p} lang="st" rows={3} value={v.message.st} onChange={(e) => setV({ ...v, message: { ...v.message, st: e.target.value } })} />}
            </Field>
          </div>
          <div className="dialog-foot">
            <WriteButton type="submit" variant="primary" busy={busy}>Save Share & earn</WriteButton>
          </div>
        </form>
      )}
    </Card>
  )
}

const today = () => new Date().toISOString().slice(0, 10)
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

/** Merchant-funded offers: extra points at one merchant, within a budget the merchant pays for. */
function OffersCard() {
  const toast = useToast()
  const offers = useAsync(() => api.loyalty.offers(), [])
  const [search, setSearch] = useState('')
  const [found, setFound] = useState<AdminUser[]>([])
  const [merchant, setMerchant] = useState<AdminUser | null>(null)
  const [title, setTitle] = useState<LocalizedText>({ en: 'Double points this week', st: '' })
  const [extraRate, setExtraRate] = useState(1)
  const [budgetPoints, setBudget] = useState(10000)
  const [startsAt, setStarts] = useState(today())
  const [endsAt, setEnds] = useState(inDays(7))
  const [busy, setBusy] = useState(false)

  const find = async () => {
    try {
      const r = await api.users.list({ query: search, role: 'merchant', pageSize: 10 })
      setFound(r.items)
      if (r.items.length === 0) toast.error('No merchant matches that.')
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  const create = async (e: FormEvent) => {
    e.preventDefault()
    if (!merchant) return toast.error('Choose a merchant first.')
    setBusy(true)
    try {
      await api.loyalty.createOffer({ merchantId: merchant.id, title, extraRate, budgetPoints, startsAt: new Date(`${startsAt}T00:00:00+02:00`).toISOString(), endsAt: new Date(`${endsAt}T23:59:59+02:00`).toISOString() })
      toast.success(`Offer created for ${merchant.businessName ?? merchant.name}.`)
      setMerchant(null)
      setFound([])
      offers.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const end = async (id: string) => {
    try {
      await api.loyalty.endOffer(id)
      offers.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  return (
    <Card title="Merchant offers">
      <ListState loading={offers.loading} error={offers.error} data={offers.data} onRetry={offers.reload} isEmpty={(d) => d.length === 0} emptyTitle="No offers yet">
        {(d) => (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Offer</th>
                  <th scope="col">Merchant</th>
                  <th scope="col" className="num">Extra / M1</th>
                  <th scope="col" className="num">Points given</th>
                  <th scope="col">Runs</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {d.map((o) => (
                  <tr key={o.id}>
                    <td>{o.title.en}</td>
                    <td>{o.merchant.businessName ?? o.merchant.name}<div className="muted small">{formatMsisdn(o.merchant.msisdn)}</div></td>
                    <td className="num">{o.extraRate}</td>
                    <td className="num">{formatCount(o.givenPoints)} / {formatCount(o.budgetPoints)}</td>
                    <td className="nowrap">{formatMaseru(o.startsAt)} – {formatMaseru(o.endsAt)}</td>
                    <td>{o.active ? <WriteButton size="sm" variant="danger" onClick={() => end(o.id)}>End</WriteButton> : <span className="chip chip-neutral">Ended</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ListState>

      <h3 className="panel-subtitle">New offer</h3>
      <form onSubmit={create} noValidate>
        <div className="grid-2">
          <Field label="Find merchant" hint="Number, name or business name">{(p) => <input {...p} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void find() } }} />}</Field>
          <div style={{ alignSelf: 'end' }}><Button size="sm" onClick={find}>Search</Button></div>
        </div>
        {found.length > 0 && (
          <Field label="Merchant">
            {(p) => (
              <select {...p} value={merchant?.id ?? ''} onChange={(e) => setMerchant(found.find((u) => u.id === e.target.value) ?? null)}>
                <option value="">Choose…</option>
                {found.map((u) => <option key={u.id} value={u.id}>{u.businessName ?? u.name} · {formatMsisdn(u.msisdn)}</option>)}
              </select>
            )}
          </Field>
        )}
        <Text2 label="Title" value={title} onChange={setTitle} />
        <div className="grid-2">
          <Num label="Extra points per M1" step={0.5} min={0.5} value={extraRate} onChange={setExtraRate} />
          <Num label="Budget (points the merchant funds)" min={1} value={budgetPoints} onChange={setBudget} />
          <Field label="Starts">{(p) => <input {...p} type="date" value={startsAt} onChange={(e) => setStarts(e.target.value)} />}</Field>
          <Field label="Ends">{(p) => <input {...p} type="date" value={endsAt} onChange={(e) => setEnds(e.target.value)} />}</Field>
        </div>
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Create offer</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function RewardsPage() {
  return (
    <>
      <PageHeader title="EcoCash Rewards" subtitle="Points customers earn on payments and milestones, Share & earn, the tiers and rewards in the app, and offers merchants fund." />
      <SummaryCard />
      <ReferralCard />
      <OffersCard />
      <SettingsCard />
    </>
  )
}
