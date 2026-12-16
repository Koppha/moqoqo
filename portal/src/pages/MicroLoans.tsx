import { useEffect, useState, type FormEvent } from 'react'
import type { LoanProduct, LoanSettings, LocalizedText, MicroLoanStatus } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { FilterChip } from '../components/dataview'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader, Pagination, WriteButton } from '../components/ui'
import { formatMoney, formatMsisdn } from '../format'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

const STATUS: Record<MicroLoanStatus, { label: string; chip: string }> = {
  active: { label: 'Active', chip: 'chip-ok' },
  overdue: { label: 'Overdue', chip: 'chip-suspended' },
  repaid: { label: 'Repaid', chip: 'chip-neutral' },
  declined: { label: 'Not approved', chip: 'chip-cancelled' },
}

function Text2({ label, value, onChange, rows = 1 }: { label: string; value: LocalizedText; onChange: (v: LocalizedText) => void; rows?: number }) {
  return (
    <div className="grid-2">
      <Field label={`${label} (English)`}>{(p) => (rows > 1 ? <textarea {...p} rows={rows} value={value.en} onChange={(e) => onChange({ ...value, en: e.target.value })} /> : <input {...p} value={value.en} onChange={(e) => onChange({ ...value, en: e.target.value })} />)}</Field>
      <Field label={`${label} (Sesotho)`}>{(p) => (rows > 1 ? <textarea {...p} lang="st" rows={rows} value={value.st} onChange={(e) => onChange({ ...value, st: e.target.value })} /> : <input {...p} lang="st" value={value.st} onChange={(e) => onChange({ ...value, st: e.target.value })} />)}</Field>
    </div>
  )
}

/** Partner, products and rules for micro loans. Values are placeholders until the lending partner sets its policy. */
function SettingsCard() {
  const toast = useToast()
  const loaded = useAsync(() => api.loans.settings(), [])
  const [v, setV] = useState<LoanSettings | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (loaded.data && !v) setV(loaded.data)
  }, [loaded.data, v])
  if (!v) return <Card title="Settings"><p className="muted">{loaded.error ? errorMessage(loaded.error) : 'Loading…'}</p></Card>
  const setProduct = (i: number, p: LoanProduct) => setV({ ...v, products: v.products.map((x, j) => (j === i ? p : x)) })
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      setV(await api.loans.saveSettings(v))
      toast.success('Micro loan settings saved. The app shows them the next time Loans opens.')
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
          <Field label="Lending partner" hint="Shown as “Small loans from …”.">{(p) => <input {...p} value={v.partnerName} onChange={(e) => setV({ ...v, partnerName: e.target.value })} />}</Field>
          <Field label="Loans in the app">
            {(p) => (
              <select {...p} value={v.enabled ? 'on' : 'off'} onChange={(e) => setV({ ...v, enabled: e.target.value === 'on' })}>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            )}
          </Field>
          <Field label="Lowest KYC tier to borrow">
            {(p) => (
              <select {...p} value={v.minKycTier} onChange={(e) => setV({ ...v, minKycTier: Number(e.target.value) as 1 | 2 })}>
                <option value={1}>Tier 1</option>
                <option value={2}>Tier 2</option>
              </select>
            )}
          </Field>
          <Field label="Remind days before the due date">{(p) => <input {...p} type="number" min={1} max={30} value={v.remindDaysBefore} onChange={(e) => setV({ ...v, remindDaysBefore: Number(e.target.value) })} />}</Field>
          <Field label="Collect on the due date" hint="Take what is owed from the wallet on the due date (borrowers agree when applying).">
            {(p) => (
              <select {...p} value={v.autoCollect ? 'on' : 'off'} onChange={(e) => setV({ ...v, autoCollect: e.target.value === 'on' })}>
                <option value="on">Yes</option>
                <option value="off">No</option>
              </select>
            )}
          </Field>
        </div>

        <h3 className="panel-subtitle">Products</h3>
        {v.products.map((p, i) => (
          <div key={i} className="card card-inset" style={{ marginBottom: 12 }}>
            <div className="grid-2">
              <Field label="Code">{(f) => <input {...f} value={p.code} onChange={(e) => setProduct(i, { ...p, code: e.target.value.toUpperCase() })} />}</Field>
              <Field label="Fee (% of the amount)">{(f) => <input {...f} type="number" min={0} max={100} step={0.5} value={p.feePercent} onChange={(e) => setProduct(i, { ...p, feePercent: Number(e.target.value) })} />}</Field>
              <Field label="Smallest amount (M)">{(f) => <input {...f} type="number" min={1} value={p.min} onChange={(e) => setProduct(i, { ...p, min: Number(e.target.value) })} />}</Field>
              <Field label="Largest amount (M)">{(f) => <input {...f} type="number" min={1} value={p.max} onChange={(e) => setProduct(i, { ...p, max: Number(e.target.value) })} />}</Field>
              <Field label="Repay within (days)">{(f) => <input {...f} type="number" min={1} max={365} value={p.termDays} onChange={(e) => setProduct(i, { ...p, termDays: Number(e.target.value) })} />}</Field>
            </div>
            <Text2 label="Name" value={p.name} onChange={(name) => setProduct(i, { ...p, name })} />
            <Button size="sm" variant="danger" onClick={() => setV({ ...v, products: v.products.filter((_, j) => j !== i) })}>Remove product</Button>
          </div>
        ))}
        <Button size="sm" onClick={() => setV({ ...v, products: [...v.products, { code: `P${v.products.length + 1}`, name: { en: 'New loan', st: '' }, min: 50, max: 500, feePercent: 10, termDays: 30 }] })}>
          Add product
        </Button>

        <h3 className="panel-subtitle">Consent shown before applying</h3>
        <Text2 label="Consent text" rows={4} value={v.consentText} onChange={(consentText) => setV({ ...v, consentText })} />
        <p className="muted small">Limits come from the wallet activity score in AI governance (Micro loans: wallet activity score), where the largest limit is set. The lending partner decides every loan.</p>
        <div className="dialog-foot">
          <WriteButton type="submit" variant="primary" busy={busy}>Save settings</WriteButton>
        </div>
      </form>
    </Card>
  )
}

export function MicroLoansPage() {
  const [status, setStatus] = useState<MicroLoanStatus | ''>('')
  const [page, setPage] = useState(1)
  const list = useAsync(() => api.loans.list({ status, page }), [status, page])
  const counts = list.data?.counts ?? {}
  return (
    <>
      <PageHeader title="Micro loans" subtitle="Small loans from the lending partner: who borrowed, what they owe, and the products and rules shown in the app." />
      <Card>
        <div className="filters">
          <FilterChip
            id="loan-status"
            label="Status"
            value={status}
            options={(Object.keys(STATUS) as MicroLoanStatus[]).map((k) => ({ value: k, label: STATUS[k].label, count: counts[`status:${k}`] ?? 0 }))}
            onChange={(v) => { setStatus(v as MicroLoanStatus | ''); setPage(1) }}
            allLabel={`All (${counts['status:all'] ?? 0})`}
          />
        </div>
        <ListState loading={list.loading} error={list.error} data={list.data} onRetry={list.reload} isEmpty={(d) => d.items.length === 0} emptyTitle="No loans yet">
          {(d) => (
            <>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Loan</th>
                      <th scope="col">Borrower</th>
                      <th scope="col" className="num">Borrowed</th>
                      <th scope="col" className="num">Still owed</th>
                      <th scope="col">Due</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.items.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <div className="mono">{l.reference}</div>
                          <div className="muted small">{l.productName.en} · {formatMaseru(l.createdAt)}{l.partnerRef ? ` · ${l.partnerRef}` : ''}</div>
                        </td>
                        <td>
                          <div>{l.borrower.name}</div>
                          <div className="muted small">{formatMsisdn(l.borrower.msisdn)}</div>
                        </td>
                        <td className="num">{formatMoney(l.amount)}</td>
                        <td className="num">{l.status === 'declined' ? '–' : formatMoney(l.outstanding)}</td>
                        <td className="nowrap">{l.status === 'declined' ? '–' : l.dueDate}</td>
                        <td>
                          <span className={`chip ${STATUS[l.status].chip}`}>{STATUS[l.status].label}</span>
                          {l.declineReason ? <div className="muted small">{l.declineReason}</div> : null}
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
      <SettingsCard />
    </>
  )
}
