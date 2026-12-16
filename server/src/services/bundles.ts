// Bundle catalogue (portal): menus with bundles at the ends, each bundle identified by its pricePlanCode. Contract:
// shared/api.ts "Bundle catalogue". The Bundles service (executor 'bundle') takes its choices from here, so buying a
// bundle keeps the service's fee, limits, PIN, receipt and EcoCash call (values.bundle = pricePlanCode).
import type { BundleCatalogue, BundleNode, BundleNodeBody, BundleTree, ServiceDef } from '../../../shared/api'
import type { Queryable } from '../db/index'
import { conflict, notFound, validation } from '../errors'
import { newId } from '../lib/crypto'
import { fromCents, paymentCents } from '../lib/money'

interface NodeRow {
  id: string; parent_id: string | null; kind: BundleNode['kind']; name: BundleNode['name']; description: BundleNode['description'] | null
  sort: number; enabled: boolean; price_plan_code: string | null; price_cents: string | null
}

const toNode = (r: NodeRow): BundleNode => ({
  id: r.id, parentId: r.parent_id, kind: r.kind, name: r.name, sort: r.sort, enabled: r.enabled,
  ...(r.description ? { description: r.description } : {}),
  ...(r.kind === 'bundle' ? { pricePlanCode: r.price_plan_code!, price: fromCents(Number(r.price_cents)) } : {}),
})

export async function allBundleNodes(q: Queryable): Promise<BundleNode[]> {
  return (await q.query<NodeRow>('SELECT * FROM bundle_nodes ORDER BY parent_id NULLS FIRST, sort, id')).map(toNode)
}

/** The tree as customers see it: enabled nodes under enabled menus; empty menus left out. */
export function buildTree(nodes: BundleNode[], enabledOnly: boolean): BundleTree[] {
  const byParent = new Map<string | null, BundleNode[]>()
  for (const n of nodes) if (!enabledOnly || n.enabled) byParent.set(n.parentId, [...(byParent.get(n.parentId) ?? []), n])
  const grow = (parent: string | null, depth: number): BundleTree[] =>
    (byParent.get(parent) ?? [])
      .sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
      .map((n) => ({ ...n, children: n.kind === 'menu' && depth < 6 ? grow(n.id, depth + 1) : [] }))
      .filter((n) => !enabledOnly || n.kind === 'bundle' || n.children.length > 0)
  return grow(null, 0)
}

/** Bundles reachable in the app (enabled, under enabled menus). */
function reachable(tree: BundleTree[]): BundleTree[] {
  return tree.flatMap((n) => (n.kind === 'bundle' ? [n] : reachable(n.children)))
}

export async function bundleCatalogue(q: Queryable): Promise<BundleCatalogue> {
  const [svc] = await q.query<{ id: string }>(`SELECT id FROM services WHERE executor = 'bundle' AND enabled ORDER BY sort, id LIMIT 1`)
  return { serviceId: svc?.id ?? null, menu: buildTree(await allBundleNodes(q), true) }
}

/**
 * The Bundles service as customers use it: its choice field lists the catalogue's bundles (value = pricePlanCode),
 * so quotes, limits, receipts and the EcoCash call use the catalogue's names and prices.
 */
export async function withCatalogueOptions(q: Queryable, def: ServiceDef): Promise<ServiceDef> {
  if (def.executor !== 'bundle') return def
  const field = def.fields.find((f) => f.key === 'bundle') ?? def.fields.find((f) => f.type === 'select')
  if (!field) return def
  const bundles = reachable(buildTree(await allBundleNodes(q), true))
  if (!bundles.length) return def
  const options = bundles.map((b) => ({ value: b.pricePlanCode!, label: b.name, amount: b.price! }))
  return { ...def, fields: def.fields.map((f) => (f === field ? { ...f, options } : f)) }
}

// ---------- portal ----------

async function checkParent(q: Queryable, id: string | null, parentId: string | null) {
  if (!parentId) return
  const nodes = await allBundleNodes(q)
  const parent = nodes.find((n) => n.id === parentId)
  if (!parent) throw validation('That menu doesn’t exist')
  if (parent.kind !== 'menu') throw validation('Bundles go inside a menu, not inside another bundle')
  // No loops, at most 6 levels.
  let depth = 1
  for (let p: BundleNode | undefined = parent; p; p = nodes.find((n) => n.id === p!.parentId)) {
    if (p.id === id) throw validation('A menu can’t go inside itself')
    if (++depth > 6) throw validation('Menus go at most 6 levels deep')
  }
}

export async function saveBundleNode(q: Queryable, id: string | null, b: BundleNodeBody): Promise<BundleNode> {
  await checkParent(q, id, b.parentId)
  const bundle = b.kind === 'bundle'
  if (bundle && !b.parentId) throw validation('Put the bundle inside a menu')
  const code = bundle ? b.pricePlanCode?.trim() : null
  if (bundle && !code) throw validation('Add the bundle’s price plan code')
  const priceCents = bundle ? paymentCents(b.price, 'price') : null
  if (code) {
    const [dup] = await q.query<{ id: string }>('SELECT id FROM bundle_nodes WHERE price_plan_code = $1 AND id <> $2', [code, id ?? ''])
    if (dup) throw conflict(`Price plan code ${code} is already used by another bundle`)
  }
  const values = [b.parentId, b.kind, JSON.stringify(b.name), b.description?.en.trim() ? JSON.stringify(b.description) : null, b.sort, b.enabled, code, priceCents]
  if (id) {
    const [cur] = await q.query<{ kind: string }>('SELECT kind FROM bundle_nodes WHERE id = $1', [id])
    if (!cur) throw notFound('Not found')
    if (cur.kind === 'menu' && b.kind === 'bundle') {
      const [child] = await q.query('SELECT 1 FROM bundle_nodes WHERE parent_id = $1 LIMIT 1', [id])
      if (child) throw conflict('This menu has items in it: move or delete them first')
    }
    await q.query(
      `UPDATE bundle_nodes SET parent_id = $2, kind = $3, name = $4, description = $5, sort = $6, enabled = $7, price_plan_code = $8, price_cents = $9, updated_at = now() WHERE id = $1`,
      [id, ...values],
    )
  } else {
    id = newId()
    await q.query(
      'INSERT INTO bundle_nodes (id, parent_id, kind, name, description, sort, enabled, price_plan_code, price_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [id, ...values],
    )
  }
  return toNode((await q.query<NodeRow>('SELECT * FROM bundle_nodes WHERE id = $1', [id]))[0])
}

export async function deleteBundleNode(q: Queryable, id: string): Promise<void> {
  const [child] = await q.query('SELECT 1 FROM bundle_nodes WHERE parent_id = $1 LIMIT 1', [id])
  if (child) throw conflict('This menu has items in it: delete or move them first')
  const r = await q.query('DELETE FROM bundle_nodes WHERE id = $1 RETURNING id', [id])
  if (!r.length) throw notFound('Not found')
}
