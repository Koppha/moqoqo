import { useState, type FormEvent } from 'react'
import type { BundleNode, BundleNodeBody } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, WriteButton } from '../components/ui'
import { formatMoney } from '../format'
import { useAsync } from '../useAsync'

type Draft = BundleNodeBody & { id: string | null }

const blank = (parentId: string | null, kind: Draft['kind'], sort: number): Draft => ({
  id: null, parentId, kind, name: { en: '', st: '' }, description: { en: '', st: '' }, sort, enabled: true,
  ...(kind === 'bundle' ? { pricePlanCode: '', price: 0 } : {}),
})

/** Add or edit one menu or bundle. */
function NodeForm({ draft, menus, onDone, onCancel }: { draft: Draft; menus: BundleNode[]; onDone: () => void; onCancel: () => void }) {
  const toast = useToast()
  const [v, setV] = useState<Draft>(draft)
  const [busy, setBusy] = useState(false)
  const bundle = v.kind === 'bundle'
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const { id, ...body } = v
      const clean: BundleNodeBody = { ...body, description: body.description?.en.trim() ? body.description : undefined, ...(bundle ? {} : { pricePlanCode: undefined, price: undefined }) }
      if (id) await api.bundles.update(id, clean)
      else await api.bundles.create(clean)
      toast.success(`${v.name.en} saved. The app shows it the next time Bundles opens.`)
      onDone()
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={save} noValidate className="card card-inset" style={{ margin: '8px 0 12px' }}>
      <div className="grid-2">
        <Field label="Type">
          {(p) => (
            <select {...p} value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value as Draft['kind'], ...(e.target.value === 'bundle' ? { pricePlanCode: v.pricePlanCode ?? '', price: v.price ?? 0 } : {}) })}>
              <option value="menu">Menu (holds menus or bundles)</option>
              <option value="bundle">Bundle</option>
            </select>
          )}
        </Field>
        <Field label="Inside">
          {(p) => (
            <select {...p} value={v.parentId ?? ''} onChange={(e) => setV({ ...v, parentId: e.target.value || null })}>
              <option value="">Top level</option>
              {menus.filter((m) => m.id !== v.id).map((m) => <option key={m.id} value={m.id}>{m.name.en}</option>)}
            </select>
          )}
        </Field>
        <Field label="Name (English)">{(p) => <input {...p} value={v.name.en} onChange={(e) => setV({ ...v, name: { ...v.name, en: e.target.value } })} />}</Field>
        <Field label="Name (Sesotho)">{(p) => <input {...p} lang="st" value={v.name.st} onChange={(e) => setV({ ...v, name: { ...v.name, st: e.target.value } })} />}</Field>
        {bundle && (
          <>
            <Field label="Price plan code" hint="The bundle’s unique pricePlanCode, sent to EcoCash/Econet when it is bought.">
              {(p) => <input {...p} className="mono" value={v.pricePlanCode ?? ''} onChange={(e) => setV({ ...v, pricePlanCode: e.target.value.trim() })} />}
            </Field>
            <Field label="Price (M)">{(p) => <input {...p} type="number" min={0.5} step={0.5} value={v.price ?? 0} onChange={(e) => setV({ ...v, price: Number(e.target.value) })} />}</Field>
            <Field label="Details (English)" hint="e.g. Valid 1 day">{(p) => <input {...p} value={v.description?.en ?? ''} onChange={(e) => setV({ ...v, description: { en: e.target.value, st: v.description?.st ?? '' } })} />}</Field>
            <Field label="Details (Sesotho)">{(p) => <input {...p} lang="st" value={v.description?.st ?? ''} onChange={(e) => setV({ ...v, description: { en: v.description?.en ?? '', st: e.target.value } })} />}</Field>
          </>
        )}
        <Field label="Order" hint="Lower numbers come first.">{(p) => <input {...p} type="number" min={0} value={v.sort} onChange={(e) => setV({ ...v, sort: Number(e.target.value) })} />}</Field>
        <Field label="In the app">
          {(p) => (
            <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
              <option value="on">Shown</option>
              <option value="off">Hidden</option>
            </select>
          )}
        </Field>
      </div>
      <div className="dialog-foot">
        <Button onClick={onCancel}>Cancel</Button>
        <WriteButton type="submit" variant="primary" busy={busy}>Save</WriteButton>
      </div>
    </form>
  )
}

export function BundlesPage() {
  const toast = useToast()
  const list = useAsync(() => api.bundles.list(), [])
  const [editing, setEditing] = useState<{ at: string; draft: Draft } | null>(null)
  const nodes = list.data ?? []
  const menus = nodes.filter((n) => n.kind === 'menu')
  const children = (parent: string | null) => nodes.filter((n) => n.parentId === parent).sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
  const nextSort = (parent: string | null) => (children(parent).at(-1)?.sort ?? 0) + 10
  const done = () => { setEditing(null); list.reload() }

  const remove = async (n: BundleNode) => {
    if (!window.confirm(`Delete ${n.name.en}?`)) return
    try {
      await api.bundles.remove(n.id)
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  const toggle = async (n: BundleNode) => {
    try {
      const { id: _id, ...body } = n
      await api.bundles.update(n.id, { ...body, enabled: !n.enabled })
      list.reload()
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  const form = (at: string) => editing?.at === at ? <NodeForm key={at} draft={editing.draft} menus={menus} onDone={done} onCancel={() => setEditing(null)} /> : null

  const rows = (parent: string | null, depth: number): React.ReactNode[] => children(parent).flatMap((n) => [
    <div key={n.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', paddingLeft: depth * 24, borderBottom: '1px solid var(--border, #e5e7eb)', opacity: n.enabled ? 1 : 0.5 }}>
      <span aria-hidden>{n.kind === 'menu' ? '▸' : '•'}</span>
      <div style={{ flex: 1 }}>
        <strong>{n.name.en}</strong>
        {n.kind === 'bundle' ? <span className="muted"> · {formatMoney(n.price ?? 0)} · <span className="mono">{n.pricePlanCode}</span>{n.pricePlanCode?.startsWith('TBC-') ? ' (placeholder)' : ''}</span> : null}
        {!n.enabled ? <span className="chip chip-neutral" style={{ marginLeft: 8 }}>Hidden</span> : null}
      </div>
      {n.kind === 'menu' && (
        <>
          <Button size="sm" onClick={() => setEditing({ at: n.id, draft: blank(n.id, 'bundle', nextSort(n.id)) })}>Add bundle</Button>
          <Button size="sm" onClick={() => setEditing({ at: n.id, draft: blank(n.id, 'menu', nextSort(n.id)) })}>Add menu</Button>
        </>
      )}
      <Button size="sm" onClick={() => setEditing({ at: n.id, draft: { ...n, id: n.id, description: n.description ?? { en: '', st: '' } } })}>Edit</Button>
      <WriteButton size="sm" onClick={() => toggle(n)}>{n.enabled ? 'Hide' : 'Show'}</WriteButton>
      <WriteButton size="sm" variant="danger" onClick={() => remove(n)}>Delete</WriteButton>
    </div>,
    <div key={`${n.id}-form`} style={{ paddingLeft: depth * 24 }}>{form(n.id)}</div>,
    ...(n.kind === 'menu' ? rows(n.id, depth + 1) : []),
  ])

  return (
    <>
      <PageHeader title="Bundles" subtitle="The bundle menus and bundles in the app, like the USSD menu. Each bundle is bought with its price plan code. Menus with no shown bundles are left out of the app." />
      <Card>
        <Button variant="primary" onClick={() => setEditing({ at: 'top', draft: blank(null, 'menu', nextSort(null)) })}>Add top-level menu</Button>
        {form('top')}
        <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No bundles yet">
          {() => <div style={{ marginTop: 12 }}>{rows(null, 0)}</div>}
        </ListState>
        <p className="muted small">Fee and limits for buying bundles are set on the Bundles service in Services. Codes starting TBC- are placeholders until ETL confirms the real price plan codes.</p>
      </Card>
    </>
  )
}
