import { useState, type FormEvent } from 'react'
import { ADVERT_PLACEMENTS, OFFER_TARGETS, type AdvertBody, type AdvertPlacement, type AdvertStats, type AdvertWithStats, type Audience } from '../../../shared/api'
import { api, API_URL, errorMessage } from '../api'
import { useAuth } from '../auth'
import { BarChart, PeriodChip } from '../components/charts'
import { Dialog } from '../components/Dialog'
import { useToast } from '../components/Toast'
import { Button, Card, ListState, Loading, ErrorState, PageHeader, ReadOnlyNotice, WriteButton } from '../components/ui'
import { formatCount } from '../format'
import { assetUrl, uploadPicture } from '../upload'
import { useAsync } from '../useAsync'
import { AUDIENCE_LABEL, TARGET_LABEL } from './HomeOffers'

const PLACE_LABEL: Record<AdvertPlacement, string> = { home: 'Home', services: 'Services tab', news: 'News & offers' }
/** The advert's share link: opens count as hits. */
export const shareLink = (code: string) => `${API_URL}/go/${code}`
const rate = (hits: number, views: number) => (views ? `${((hits / views) * 100).toFixed(1)}%` : '—')

const now = () => new Date().toISOString()
const blank = (): AdvertBody => ({
  name: '', advertiser: '', image: '', alt: '', target: null, placements: ['home'], audience: 'all', startsAt: now(), endsAt: null, sort: 50, enabled: false,
})
const isLive = (a: AdvertBody) => a.enabled && new Date(a.startsAt) <= new Date() && (!a.endsAt || new Date(a.endsAt) > new Date())

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="kpi">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="muted small">{hint}</div>}
    </div>
  )
}

function CopyLink({ code }: { code: string }) {
  const toast = useToast()
  const link = shareLink(code)
  return (
    <span className="row-gap advert-link">
      <a href={link} target="_blank" rel="noreferrer" className="mono small">/go/{code}</a>
      <Button size="sm" variant="ghost" onClick={(e) => {
        e.stopPropagation()
        navigator.clipboard.writeText(link).then(() => toast.success('Link copied'), () => toast.error(link))
      }}>Copy</Button>
    </span>
  )
}

export function AdvertsPage() {
  const list = useAsync(() => api.adverts.list(), [])
  const services = useAsync(() => api.services.list(), [])
  const [editing, setEditing] = useState<{ id: string | null; code?: string; body: AdvertBody } | null>(null)
  const [report, setReport] = useState<AdvertWithStats | null>(null)
  const totals = (list.data ?? []).reduce<AdvertStats>(
    (t, a) => ({ views: t.views + a.stats.views, uniqueViews: t.uniqueViews + a.stats.uniqueViews, hits: t.hits + a.stats.hits, uniqueHits: t.uniqueHits + a.stats.uniqueHits, appHits: t.appHits + a.stats.appHits, linkHits: t.linkHits + a.stats.linkHits }),
    { views: 0, uniqueViews: 0, hits: 0, uniqueHits: 0, appHits: 0, linkHits: 0 },
  )
  return (
    <>
      <PageHeader title="Adverts" subtitle="Banners from advertisers on Home, the Services tab or News & offers. Each advert has a share link; views, hits and unique hits are counted." />
      <Card>
        <div className="kpi-grid">
          <Kpi label="Showing now" value={formatCount((list.data ?? []).filter(isLive).length)} />
          <Kpi label="Views" value={formatCount(totals.views)} />
          <Kpi label="Hits" value={formatCount(totals.hits)} hint={`${formatCount(totals.appHits)} in the app · ${formatCount(totals.linkHits)} by link`} />
          <Kpi label="Unique hits" value={formatCount(totals.uniqueHits)} />
          <Kpi label="Hit rate" value={rate(totals.appHits, totals.views)} hint="Taps in the app ÷ views" />
        </div>
        <p className="muted small">A hit is a tap on the banner in the app or an open of its share link. Unique hits count each person (app) or each browser (link) once. Link previews and bots aren't counted.</p>
      </Card>
      <div style={{ height: 16 }} />
      <Card title="All adverts" actions={<WriteButton variant="primary" onClick={() => setEditing({ id: null, body: blank() })}>New advert</WriteButton>}>
        <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No adverts yet">
          {(d) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Banner</th>
                    <th scope="col">Advert</th>
                    <th scope="col">Where</th>
                    <th scope="col" className="num">Views</th>
                    <th scope="col" className="num">Hits</th>
                    <th scope="col" className="num">Unique hits</th>
                    <th scope="col" className="num">Hit rate</th>
                    <th scope="col">Share link</th>
                    <th scope="col"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {d.map((a) => {
                    const { id, code, name, advertiser, image, alt, target, placements, audience, startsAt, endsAt, sort, enabled } = a
                    const body: AdvertBody = { name, advertiser, image, alt, target, placements, audience, startsAt, endsAt, sort, enabled }
                    return (
                      <tr key={id}>
                        <td><img className="advert-thumb" src={assetUrl(a.image)} alt={a.alt || a.advertiser} /></td>
                        <td>
                          <strong>{a.name}</strong>
                          <div className="muted small">{a.advertiser}</div>
                          <span className={`chip ${isLive(a) ? 'chip-ok' : 'chip-neutral'}`}>{isLive(a) ? 'Showing' : a.enabled ? 'Scheduled / ended' : 'Off'}</span>
                        </td>
                        <td className="small">{a.placements.map((p) => PLACE_LABEL[p]).join(', ')}<div className="muted">{AUDIENCE_LABEL[a.audience]}</div></td>
                        <td className="num">{formatCount(a.stats.views)}<div className="muted small">{formatCount(a.stats.uniqueViews)} people</div></td>
                        <td className="num">{formatCount(a.stats.hits)}<div className="muted small">{formatCount(a.stats.appHits)} app · {formatCount(a.stats.linkHits)} link</div></td>
                        <td className="num"><strong>{formatCount(a.stats.uniqueHits)}</strong></td>
                        <td className="num">{rate(a.stats.appHits, a.stats.views)}</td>
                        <td><CopyLink code={code} /></td>
                        <td>
                          <span className="row-gap">
                            <Button size="sm" onClick={() => setReport(a)}>Stats</Button>
                            <Button size="sm" variant="ghost" onClick={() => setEditing({ id, code, body })}>Edit</Button>
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </ListState>
      </Card>
      {editing && (
        <AdvertEditor id={editing.id} code={editing.code} initial={editing.body} services={services.data ?? []}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); list.reload() }} />
      )}
      {report && <AdvertReportDialog advert={report} onClose={() => setReport(null)} />}
    </>
  )
}

function AdvertReportDialog({ advert, onClose }: { advert: AdvertWithStats; onClose: () => void }) {
  const [days, setDays] = useState(30)
  const r = useAsync(() => api.adverts.stats(advert.id, days), [advert.id, days])
  const dayList = r.data?.days.map((x) => x.day) ?? []
  return (
    <Dialog title={`${advert.name} · ${advert.advertiser}`} onClose={onClose} size="lg" variant="panel" footer={<Button onClick={onClose}>Close</Button>}>
      <img className="advert-banner-lg" src={assetUrl(advert.image)} alt={advert.alt || advert.advertiser} />
      <p className="small">Share link: <CopyLink code={advert.code} /></p>
      {r.error ? <ErrorState error={r.error} onRetry={r.reload} /> : !r.data ? <Loading /> : (
        <>
          <div className="kpi-grid">
            <Kpi label="Views" value={formatCount(r.data.totals.views)} hint={`${formatCount(r.data.totals.uniqueViews)} people`} />
            <Kpi label="Hits" value={formatCount(r.data.totals.hits)} hint={`${formatCount(r.data.totals.appHits)} app · ${formatCount(r.data.totals.linkHits)} link`} />
            <Kpi label="Unique hits" value={formatCount(r.data.totals.uniqueHits)} />
            <Kpi label="Hit rate" value={rate(r.data.totals.appHits, r.data.totals.views)} />
          </div>
          <div className="advert-period">
            <strong>Day by day</strong>
            <PeriodChip id="period-advert" days={dayList} value={days} onChange={setDays} />
          </div>
          <p className="muted small">Hits per day</p>
          <BarChart days={dayList} values={r.data.days.map((x) => x.hits)} color="purple" label="Hits per day" />
          <p className="muted small">Unique hits per day</p>
          <BarChart days={dayList} values={r.data.days.map((x) => x.uniqueHits)} color="teal" label="Unique hits per day" />
          <p className="muted small">Views per day</p>
          <BarChart days={dayList} values={r.data.days.map((x) => x.views)} color="purple" label="Views per day" />
        </>
      )}
    </Dialog>
  )
}

const local = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '')
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : null)

function AdvertEditor({ id, code, initial, services, onClose, onSaved }: {
  id: string | null; code?: string; initial: AdvertBody; services: { id: string; name: { en: string } }[]; onClose: () => void; onSaved: () => void
}) {
  const { canWrite } = useAuth()
  const toast = useToast()
  const [v, setV] = useState<AdvertBody>(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = <K extends keyof AdvertBody>(k: K, value: AdvertBody[K]) => setV((x) => ({ ...x, [k]: value }))
  const kind = v.target?.startsWith('url:') ? 'url' : v.target?.startsWith('service:') ? 'service' : v.target ? 'screen' : 'none'

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!v.image) return setError('Upload a banner picture')
    setBusy(true)
    setError(null)
    try {
      if (id) await api.adverts.update(id, v)
      else await api.adverts.create(v)
      toast.success(id ? 'Advert saved.' : 'Advert created. Its share link is in the list.')
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!id || !window.confirm('Delete this advert and its counts? Its share link stops working.')) return
    try {
      await api.adverts.remove(id)
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
    }
  }
  const togglePlace = (p: AdvertPlacement, on: boolean) => set('placements', on ? [...v.placements, p] : v.placements.filter((x) => x !== p))

  return (
    <Dialog title={id ? 'Edit advert' : 'New advert'} onClose={onClose} size="lg" variant="panel"
      footer={<>{id && <WriteButton variant="danger" onClick={remove}>Delete</WriteButton>}<Button onClick={onClose}>Cancel</Button><WriteButton type="submit" form="advert-form" variant="primary" busy={busy}>Save</WriteButton></>}>
      {!canWrite && <ReadOnlyNotice />}
      {v.image
        ? <img className="advert-banner-lg" src={assetUrl(v.image)} alt={v.alt || v.advertiser} />
        : <div className="advert-banner-empty">Banner picture, about 3 × 1 (for example 1200 × 400)</div>}
      {code && <p className="small">Share link: <CopyLink code={code} /></p>}
      <form id="advert-form" onSubmit={save} noValidate>
        <fieldset className="plain-fieldset" disabled={!canWrite || busy}>
          <legend className="sr-only">Advert</legend>
          <div className="grid-2">
            <label className="field"><span className="field-label">Advert name (staff only)</span><input maxLength={80} value={v.name} onChange={(e) => set('name', e.target.value)} placeholder="December phones" /></label>
            <label className="field"><span className="field-label">Advertiser</span><input maxLength={80} value={v.advertiser} onChange={(e) => set('advertiser', e.target.value)} placeholder="Shown as “Ad · Advertiser”" /></label>
          </div>
          <div className="grid-2">
            <div className="field">
              <span className="field-label">Banner picture</span>
              <div className="row-gap">
                <label htmlFor="advert-pic" className="btn btn-sm btn-secondary">{v.image ? 'Replace picture' : 'Upload picture'}</label>
                <input id="advert-pic" type="file" accept="image/png,image/jpeg" className="sr-only" onChange={async (e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (!file) return
                  try { set('image', (await uploadPicture(file, 'banner')).path) } catch (err) { setError(err instanceof Error && !('status' in err) ? err.message : errorMessage(err)) }
                }} />
              </div>
            </div>
            <label className="field"><span className="field-label">Description for screen readers</span><input maxLength={160} value={v.alt} onChange={(e) => set('alt', e.target.value)} placeholder="Phones from M999 at Vodashop" /></label>
          </div>
          <div className="grid-2">
            <label className="field"><span className="field-label">Link: tapping it opens</span>
              <select value={kind} onChange={(e) => set('target', e.target.value === 'none' ? null : e.target.value === 'url' ? 'url:https://' : e.target.value === 'service' ? `service:${services[0]?.id ?? ''}` : 'send')}>
                <option value="url">A web page</option><option value="screen">An EcoCash Super App screen</option><option value="service">A service</option><option value="none">Nothing</option>
              </select>
            </label>
            {kind === 'screen' && (
              <label className="field"><span className="field-label">Screen</span>
                <select value={v.target ?? ''} onChange={(e) => set('target', e.target.value as AdvertBody['target'])}>
                  {OFFER_TARGETS.map((t) => <option key={t} value={t}>{TARGET_LABEL[t]}</option>)}
                </select>
              </label>
            )}
            {kind === 'service' && (
              <label className="field"><span className="field-label">Service</span>
                <select value={v.target ?? ''} onChange={(e) => set('target', e.target.value as AdvertBody['target'])}>
                  {services.map((sv) => <option key={sv.id} value={`service:${sv.id}`}>{sv.name.en}</option>)}
                </select>
              </label>
            )}
            {kind === 'url' && (
              <label className="field"><span className="field-label">Web page (https)</span>
                <input value={(v.target ?? '').replace(/^url:/, '')} onChange={(e) => set('target', `url:${e.target.value}` as AdvertBody['target'])} placeholder="https://www.advertiser.co.ls/…" />
              </label>
            )}
          </div>
          <p className="muted small field-hint">The share link goes straight to the web page. For a screen or service it shows the banner with “Open in EcoCash Super App”.</p>
          <div className="field">
            <span className="field-label">Where it shows</span>
            <div className="row-gap">
              {ADVERT_PLACEMENTS.map((p) => (
                <label key={p} className="check"><input type="checkbox" checked={v.placements.includes(p)} onChange={(e) => togglePlace(p, e.target.checked)} /> {PLACE_LABEL[p]}</label>
              ))}
            </div>
          </div>
          <div className="grid-2">
            <label className="field"><span className="field-label">Who sees it</span>
              <select value={v.audience} onChange={(e) => set('audience', e.target.value as Audience)}>
                {(Object.keys(AUDIENCE_LABEL) as Audience[]).map((a) => <option key={a} value={a}>{AUDIENCE_LABEL[a]}</option>)}
              </select>
            </label>
            <label className="field"><span className="field-label">Order (lower first)</span><input type="number" value={v.sort} onChange={(e) => set('sort', Number(e.target.value) || 0)} /></label>
            <label className="field"><span className="field-label">From</span><input type="datetime-local" value={local(v.startsAt)} onChange={(e) => set('startsAt', fromLocal(e.target.value) ?? now())} /></label>
            <label className="field"><span className="field-label">Until (empty = no end)</span><input type="datetime-local" value={local(v.endsAt)} onChange={(e) => set('endsAt', fromLocal(e.target.value))} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={v.enabled} onChange={(e) => set('enabled', e.target.checked)} /> On</label>
          {error && <p className="field-error" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>
  )
}
