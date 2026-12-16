import { useState } from 'react'
import { APP_NAMES, type AppAnalytics, type AppKind, type StoreStatus } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { BarChart, compact, PeriodChip } from '../components/charts'
import { FilterChip, TableCard } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Card, ErrorState, Loading, PageHeader, WriteButton } from '../components/ui'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'
import { Kpi } from './Performance'

const STORE_NAME: Record<StoreStatus['store'], string> = { play: 'Google Play', app_store: 'App Store' }
const pct = (n: number | null) => (n === null ? '–' : `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`)
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`)

/** Every Maseru day of the period, oldest first, so a day with nothing still shows. */
function periodDays(days: number): string[] {
  const today = new Date(Date.now() + 2 * 3600_000)
  return Array.from({ length: days }, (_, i) => new Date(today.getTime() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10))
}
const valuesFor = <T extends { day: string }>(days: string[], rows: T[], pick: (r: T) => number) => {
  const by = new Map(rows.map((r) => [r.day, pick(r)]))
  return days.map((d) => by.get(d) ?? 0)
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="kpi-foot muted">{hint}</div>}
    </div>
  )
}

function Stores({ stores, onSynced }: { stores: StoreStatus[]; onSynced: () => void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const sync = async () => {
    setBusy(true)
    try {
      const status = await api.syncStores()
      const failed = status.filter((s) => s.connected && s.lastSync && !s.lastSync.ok)
      if (failed.length) toast.error(`${failed.map((s) => STORE_NAME[s.store]).join(' and ')}: ${failed[0].lastSync?.error}`)
      else toast.success('Store numbers updated.')
      onSynced()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="store-status">
      {stores.map((s) => (
        <p key={s.store} className="small">
          <strong>{STORE_NAME[s.store]}:</strong>{' '}
          {!s.connected ? (
            <span className="muted">not connected (its key isn’t set on the server)</span>
          ) : !s.lastSync ? (
            <span className="muted">connected, not synced yet</span>
          ) : s.lastSync.ok ? (
            <span>synced {formatMaseru(s.lastSync.at)}</span>
          ) : (
            <span className="form-error">failed {formatMaseru(s.lastSync.at)}: {s.lastSync.error}</span>
          )}
        </p>
      ))}
      {stores.some((s) => s.connected) && (
        <WriteButton size="sm" busy={busy} onClick={sync}>
          Sync now
        </WriteButton>
      )}
    </div>
  )
}

function Report({ r, onSynced }: { r: AppAnalytics; onSynced: () => void }) {
  const days = periodDays(r.days)
  const d = r.downloads
  const firstOpens = d.source === 'first_opens'
  return (
    <>
      <Card title="Downloads" icon="download" tone="blue">
        {firstOpens && (
          <p className="notice small">
            The stores aren’t connected yet, so these are <strong>first opens</strong> our server has seen (Android and iPhone), not store
            downloads. They are lower than downloads: people who install and never open the app aren’t counted.
          </p>
        )}
        <div className="kpi-grid">
          <Kpi label={firstOpens ? 'First opens' : 'Downloads'} pair={d.total} />
          <Kpi label={firstOpens ? 'Android' : 'Google Play'} pair={d.play} />
          <Kpi label={firstOpens ? 'iPhone' : 'App Store'} pair={d.appStore} />
        </div>
        <BarChart days={days} values={valuesFor(days, d.perDay, (x) => x.play + x.appStore)} color="purple" label={`${firstOpens ? 'First opens' : 'Downloads'} per day`} format={compact} />
        <Stores stores={d.stores} onSynced={onSynced} />
      </Card>

      <Card title="Usage" icon="users" tone="purple">
        <div className="kpi-grid">
          <Stat label="Active today" value={r.usage.dau.toLocaleString('en')} hint="People who used the app today" />
          <Stat label="Active this week" value={r.usage.wau.toLocaleString('en')} hint="Last 7 days" />
          <Stat label="Active this month" value={r.usage.mau.toLocaleString('en')} hint="Last 30 days" />
          <Stat label="Stickiness" value={pct(r.usage.stickiness)} hint="Today’s people of the month’s" />
          {r.usage.retention.map((x) => (
            <Stat key={x.after} label={`Back after ${x.after} ${x.after === 1 ? 'day' : 'days'}`} value={pct(x.rate)} hint={`Of ${x.cohort.toLocaleString('en')} new people`} />
          ))}
        </div>
        <BarChart days={days} values={valuesFor(days, r.usage.perDay, (x) => x.active)} color="teal" label="People active per day" format={compact} />
        <p className="muted small">New people per day: {r.usage.perDay.reduce((a, x) => a + x.newPeople, 0).toLocaleString('en')} in the period.</p>
      </Card>

      <div className="grid-2">
        <TableCard title="Mini apps" count={r.usage.miniApps.length} unit={['mini app', 'mini apps']}>
          {r.usage.miniApps.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Mini app</th>
                  <th scope="col" className="num">People</th>
                  <th scope="col" className="num">Screens opened</th>
                </tr>
              </thead>
              <tbody>
                {r.usage.miniApps.map((m) => (
                  <tr key={m.key}>
                    <td>{m.name}</td>
                    <td className="num">{m.people.toLocaleString('en')}</td>
                    <td className="num">{m.opens.toLocaleString('en')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No mini app opened yet in this period (apps report screens from this version on).</p>
          )}
        </TableCard>
        <TableCard title="Top screens" count={r.usage.screens.length} unit={['screen', 'screens']}>
          {r.usage.screens.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Screen</th>
                  <th scope="col" className="num">Views</th>
                  <th scope="col" className="num">People</th>
                </tr>
              </thead>
              <tbody>
                {r.usage.screens.map((s) => (
                  <tr key={s.name}>
                    <td className="mono">{s.name}</td>
                    <td className="num">{s.views.toLocaleString('en')}</td>
                    <td className="num">{s.people.toLocaleString('en')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No screens reported yet.</p>
          )}
        </TableCard>
      </div>

      <Card title="Sign-ins" icon="shield" tone="purple">
        <div className="kpi-grid">
          <Kpi label="Sign-ins" pair={r.signIns.total} />
          <Kpi label="Refused (wrong PIN and the like)" pair={r.signIns.failed} />
          <Kpi label="PINs locked" pair={r.signIns.pinLocked} />
          <Kpi label="Phones set up" pair={r.signIns.phoneSetups} />
          <Stat label="Sign-ins that worked" value={pct(r.signIns.successRate)} />
        </div>
        <BarChart days={days} values={valuesFor(days, r.signIns.perDay, (x) => x.signIns)} color="purple" label="Sign-ins per day" format={compact} />
        <p className="muted small">Patterns of attack and the wallets behind them are in Sign-in monitoring.</p>
      </Card>

      <Card title="App performance" icon="trend" tone="blue">
        <div className="kpi-grid">
          <Stat label="People without errors" value={pct(r.performance.errorFreeUsers)} hint="Of installs that opened the app" />
          <Stat label="Start time (typical)" value={r.performance.launchMs ? ms(r.performance.launchMs.p50) : '–'} hint="Half of launches are faster" />
          <Stat label="Start time (slowest 5%)" value={r.performance.launchMs ? ms(r.performance.launchMs.p95) : '–'} />
          <Stat label="Server errors" value={pct(r.performance.api.errorRate)} hint={`Of ${compact(r.performance.api.requests)} app requests`} />
          <Stat label="Server response" value={r.performance.api.avgMs === null ? '–' : ms(r.performance.api.avgMs)} hint="Average" />
        </div>
        {r.performance.errors.length ? (
          <table className="table">
            <caption className="sr-only">Most common app errors</caption>
            <thead>
              <tr>
                <th scope="col">Error in the app</th>
                <th scope="col" className="num">Times</th>
                <th scope="col" className="num">Installs</th>
              </tr>
            </thead>
            <tbody>
              {r.performance.errors.map((e) => (
                <tr key={e.name}>
                  <td className="mono small">{e.name}</td>
                  <td className="num">{e.count}</td>
                  <td className="num">{e.people}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">No app errors reported in this period.</p>
        )}
        <p className="muted small">API speed by area is in Performance › System.</p>
      </Card>

      <Card title="Installs">
        <div className="kpi-grid">
          <Kpi label="First opens" pair={r.installs.firstOpens} />
          <Stat label="Android installs seen" value={r.installs.android.toLocaleString('en')} hint="All time" />
          <Stat label="iPhone installs seen" value={r.installs.ios.toLocaleString('en')} hint="All time" />
        </div>
        {r.installs.versions.length > 0 && (
          <p className="small">
            App versions in use:{' '}
            {r.installs.versions.map((v) => `${v.version} (${v.installs.toLocaleString('en')})`).join(' · ')}
          </p>
        )}
      </Card>
    </>
  )
}

export function AppAnalyticsPage() {
  const [days, setDays] = useState(30)
  const [app, setApp] = useState<AppKind | ''>('')
  const r = useAsync(() => api.appAnalytics(days, app), [days, app])
  return (
    <>
      <PageHeader
        crumbs={['Insights', 'App analytics']}
        title="App analytics"
        subtitle="Downloads from the stores, how many people use the apps and what they use, sign-ins, and how the apps perform."
        views={
          <>
            <PeriodChip id="period-app-analytics" days={periodDays(days)} value={days} onChange={setDays} />
            <FilterChip
              id="app-filter"
              label="App"
              value={app}
              options={(['customer', 'business', 'ecosure', 'society'] as AppKind[]).map((k) => ({ value: k, label: APP_NAMES[k] }))}
              onChange={(v) => setApp(v as AppKind | '')}
              allLabel="All apps"
            />
          </>
        }
      />
      {r.error ? <ErrorState error={r.error} onRetry={r.reload} /> : !r.data ? <Loading /> : <Report r={r.data} onSynced={r.reload} />}
    </>
  )
}
