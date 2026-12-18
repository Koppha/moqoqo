import { useEffect, useState, type FormEvent } from 'react'
import type { AdminUser, LocalizedText, MarketCategory, MarketOrder, MarketOrderStatus, MarketSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatCount, formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

const STATUS: Record<MarketOrderStatus, { label: string; chip: string }> = {
  paid: { label: 'Paid', chip: 'chip-neutral' },
  ready: { label: 'Ready to collect', chip: 'chip-neutral' },
  sent: { label: 'Sent', chip: 'chip-neutral' },
  completed: { label: 'Complete', chip: 'chip-ok' },
  cancelled: { label: 'Cancelled', chip: 'chip-cancelled' },
  disputed: { label: 'Disputed', chip: 'chip-suspended' },
}
const KIND = { physical: 'Goods', digital: 'Voucher', service: 'Service' } as const
const HOW = { pickup: 'Collect', delivery: 'Delivery', instant: 'Instant' } as const

function Text2({ label, value, onChange }: { label: string; value: LocalizedText; onChange: (v: LocalizedText) => void }) {
  return (
    <div className="grid-2">
      <Field label={`${label} (English)`}>{(p) => <input {...p} value={value.en} onChange={(e) => onChange({ ...value, en: e.target.value })} />}</Field>
      <Field label={`${label} (Sesotho)`}>{(p) => <input {...p} lang="st" value={value.st} onChange={(e) => onChange({ ...value, st: e.target.value })} />}</Field>
    </div>
  )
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
  const s = useAsync(() => api.market.summary(), [])
  return (
    <Card title="Last 30 days">
      <ListState loading={s.loading} error={s.error} data={s.data} onRetry={s.reload} isEmpty={() => false} emptyTitle="">
        {(d) => (
          <div className="kpi-grid">
            <Kpi label="Sales" value={formatMoney(d.sales30d)} hint={`${formatCount(d.orders30d)} orders`} />
            <Kpi label="Commission" value={formatMoney(d.commission30d)} />
            <Kpi label="Held for buyers" value={formatMoney(d.heldInEscrow)} hint="Escrow, now" />
            <Kpi label="Open disputes" value={formatCount(d.openDisputes)} />
            <Kpi label="Items for sale" value={formatCount(d.products)} hint={`${formatCount(d.sellers)} sellers`} />
          </div>
        )}
      </ListState>
    </Card>
  )
}

/** Decide a dispute: refund the buyer, or pay the seller. */
function Resolve({ order, onDone }: { order: MarketOrder; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (outcome: 'refund' | 'release') => {
    setBusy(true)
    try {
      await api.market.resolve(order.id, { outcome, note })
      toast.success(outcome === 'refund' ? `${order.reference}: the buyer got ${formatMoney(order.total)} back.` : `${order.reference}: the seller was paid.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 220 }}>
      <input aria-label={`Decision note for ${order.reference}`} placeholder="Note to both (required)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ display: 'flex', gap: 6 }}>
        <WriteButton size="sm" variant="danger" busy={busy} disabled={note.trim().length < 3} onClick={() => go('refund')}>Refund buyer</WriteButton>
        <WriteButton size="sm" busy={busy} disabled={note.trim().length < 3} onClick={() => go('release')}>Pay seller</WriteButton>
      </div>
    </div>
  )
}

function OrdersCard() {
  const [status, setStatus] = useState<MarketOrderStatus | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.market.orders({ status, page }), [status, page])
  const counts = list.data?.counts ?? {}
  return (
    <Card title="Orders">
      <div className="filters">
        <FilterChip id="market-status" label="Status" value={status}
          options={(Object.keys(STATUS) as MarketOrderStatus[]).map((k) => ({ value: k, label: STATUS[k].label, count: counts[`status:${k}`] ?? 0 }))}
          onChange={(v) => { setStatus(v as MarketOrderStatus | ''); setPage(1) }} allLabel={`All (${counts['status:all'] ?? 0})`} />
      </div>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No orders yet">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Buyer</th>
                    <th scope="col">Seller</th>
                    <th scope="col" className="num">Total</th>
                    <th scope="col" className="num">Commission</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {d.items.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <div className="mono">{o.reference}</div>
                        <div className="muted small">{o.quantity} × {o.product.title} · {KIND[o.product.kind]} · {HOW[o.fulfilment]}{o.escrow ? ' · escrow' : ''}</div>
                        <div className="muted small">{formatMaseru(o.createdAt)}</div>
                      </td>
                      <td>{o.buyer.name}<div className="muted small">{formatMsisdn(o.buyer.msisdn)}</div></td>
                      <td>{o.seller.businessName ?? o.seller.name}<div className="muted small">{formatMsisdn(o.seller.msisdn)}</div></td>
                      <td className="num">{formatMoney(o.total)}</td>
                      <td className="num">{formatMoney(o.commission)}</td>
                      <td>
                        <span className={`chip ${STATUS[o.status].chip}`}>{STATUS[o.status].label}</span>
                        {o.disputeReason ? <div className="small">“{o.disputeReason}”</div> : null}
                        {o.resolution ? <div className="muted small">{o.resolution}</div> : null}
                        {o.status === 'disputed' ? <Resolve order={o} onDone={list.reload} /> : null}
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

function ProductsCard() {
  const toast = useToast()
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.market.products({ q: search, page }), [search, page])
  const setStatus = async (id: string, status: 'active' | 'removed') => {
    try {
      await api.market.setProductStatus(id, status)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Items for sale">
      <form className="filters" onSubmit={(e) => { e.preventDefault(); setSearch(q); setPage(1) }}>
        <input aria-label="Search items" placeholder="Item, shop or number" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button size="sm" type="submit">Search</Button>
      </form>
      <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No items">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Item</th><th scope="col">Seller</th><th scope="col" className="num">Price</th><th scope="col" className="num">Stock</th><th scope="col">Status</th><th scope="col" /></tr>
                </thead>
                <tbody>
                  {d.items.map((p) => (
                    <tr key={p.id}>
                      <td>{p.title}<div className="muted small">{KIND[p.kind]} · {p.categoryId}</div></td>
                      <td>{p.seller.businessName ?? p.seller.name}{p.seller.etlShop ? ' ✓' : ''}<div className="muted small">{formatMsisdn(p.seller.msisdn)}</div></td>
                      <td className="num">{formatMoney(p.price)}</td>
                      <td className="num">{p.stock == null ? '–' : formatCount(p.stock)}</td>
                      <td><span className={`chip ${p.status === 'active' ? 'chip-ok' : p.status === 'removed' ? 'chip-cancelled' : 'chip-neutral'}`}>{p.status}</span></td>
                      <td>{p.status === 'removed'
                        ? <WriteButton size="sm" onClick={() => setStatus(p.id, 'active')}>Restore</WriteButton>
                        : <WriteButton size="sm" variant="danger" onClick={() => setStatus(p.id, 'removed')}>Remove</WriteButton>}</td>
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

/** Categories, commission, escrow, release days, official ETL shops and the buyer notice. Placeholders until ETL decides. */
function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.market.settings(), [])
  const [v, setV] = useState<MarketSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [shopSearch, setShopSearch] = useState('')
  const [found, setFound] = useState<AdminUser[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const setCat = (i: number, c: MarketCategory) => setV({ ...v, categories: v.categories.map((x, j) => (j === i ? c : x)) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.market.saveSettings(v))
      toast.success('Marketplace settings saved.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const find = async () => {
    try {
      const r = await api.users.list({ query: shopSearch, role: 'merchant', pageSize: 10 })
      setFound(r.items)
      setNames((n) => ({ ...n, ...Object.fromEntries(r.items.map((u) => [u.id, u.businessName ?? u.name])) }))
      if (!r.items.length) toast.error('No merchant matches that.')
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return (
    <Card title="Settings">
      <form onSubmit={save} noValidate>
        <div className="grid-2">
          <Field label="Marketplace in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="Release held money after (days)" hint="Counted from when the seller marks an order sent or done.">
            {(p) => <input {...p} type="number" min={1} max={30} value={v.autoReleaseDays} onChange={(e) => setV({ ...v, autoReleaseDays: Number(e.target.value) })} />}
          </Field>
        </div>
        <Text2 label="Buyer protection notice" value={v.buyerNotice} onChange={(buyerNotice) => setV({ ...v, buyerNotice })} />

        <h3 className="panel-subtitle">Categories</h3>
        {v.categories.map((c, i) => (
          <div key={i} className="card card-inset" style={{ marginBottom: 12 }}>
            <div className="grid-2">
              <Field label="Id">{(f) => <input {...f} value={c.id} onChange={(e) => setCat(i, { ...c, id: e.target.value.toLowerCase() })} />}</Field>
              <Field label="Icon" hint="Ionicons name, e.g. basket">{(f) => <input {...f} value={c.icon} onChange={(e) => setCat(i, { ...c, icon: e.target.value })} />}</Field>
              <Field label="Commission (%)">{(f) => <input {...f} type="number" min={0} max={50} step={0.5} value={c.commissionPercent} onChange={(e) => setCat(i, { ...c, commissionPercent: Number(e.target.value) })} />}</Field>
              <Field label="Payment" hint="Vouchers are always paid at once.">
                {(f) => (
                  <select {...f} value={c.escrow ? 'escrow' : 'direct'} onChange={(e) => setCat(i, { ...c, escrow: e.target.value === 'escrow' })}>
                    <option value="escrow">Held until the buyer confirms</option>
                    <option value="direct">Straight to the seller</option>
                  </select>
                )}
              </Field>
            </div>
            <Text2 label="Name" value={c.name} onChange={(name) => setCat(i, { ...c, name })} />
            <Button size="sm" variant="danger" onClick={() => setV({ ...v, categories: v.categories.filter((_, j) => j !== i) })}>Remove category</Button>
          </div>
        ))}
        <Button size="sm" onClick={() => setV({ ...v, categories: [...v.categories, { id: `cat-${v.categories.length + 1}`, name: { en: 'New category', st: '' }, icon: 'pricetag', commissionPercent: 5, escrow: true }] })}>Add category</Button>

        <h3 className="panel-subtitle">Official Econet shops</h3>
        <p className="muted small">Shown first in the app with an “Econet shop” badge.</p>
        <ul>
          {v.officialMerchantIds.map((id) => (
            <li key={id}>{names[id] ?? id} <Button size="sm" variant="danger" onClick={() => setV({ ...v, officialMerchantIds: v.officialMerchantIds.filter((x) => x !== id) })}>Remove</Button></li>
          ))}
        </ul>
        <div className="grid-2">
          <Field label="Find merchant">{(p) => <input {...p} value={shopSearch} onChange={(e) => setShopSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void find() } }} />}</Field>
          <div style={{ alignSelf: 'end' }}><Button size="sm" onClick={find}>Search</Button></div>
        </div>
        {found.map((u) => (
          <div key={u.id}>
            {u.businessName ?? u.name} · {formatMsisdn(u.msisdn)}{' '}
            {!v.officialMerchantIds.includes(u.id) && <Button size="sm" onClick={() => setV({ ...v, officialMerchantIds: [...v.officialMerchantIds, u.id] })}>Add as Econet shop</Button>}
          </div>
        ))}
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function MarketplacePage() {
  return (
    <>
      <PageHeader title="Marketplace" subtitle="Goods, vouchers and services sold by EcoCash merchants: orders, disputes, items, and the rules shown in the app." />
      <SummaryCard />
      <OrdersCard />
      <ProductsCard />
      <SettingsCard />
    </>
  )
}
