import { useEffect, useState, type FormEvent } from 'react'
import type { School, SchoolsSettings } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useToast } from '../components/Toast'
import { Card, Field, PageHeader, WriteButton } from '../components/ui'

const blank = (): School => ({ code: '', name: '', town: '', referenceLabel: 'Student number', referenceHint: '', referencePattern: '', enabled: true })

/**
 * School fees: the schools customers can pick in the app. Each school is an EcoCash merchant (its merchant code); the
 * customer's reference (student number…) goes in the payment note, so the school sees it on its receipt and statement.
 */
export function SchoolsPage() {
  const toast = useToast()
  const [v, setV] = useState<SchoolsSettings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.schools.get().then(setV, (e) => setError(errorMessage(e)))
  }, [])

  const set = (i: number, patch: Partial<School>) => v && setV({ ...v, schools: v.schools.map((s, j) => (j === i ? { ...s, ...patch } : s)) })

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!v) return
    setBusy(true)
    try {
      // Empty optional fields are left out rather than saved as "".
      const schools = v.schools.map((s) => ({
        ...s,
        town: s.town?.trim() || undefined,
        referenceHint: s.referenceHint?.trim() || undefined,
        referencePattern: s.referencePattern?.trim() || undefined,
      }))
      setV(await api.schools.save({ ...v, schools }))
      toast.success('Schools saved.')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeader title="School fees" subtitle="Schools customers pay fees to. Each is an EcoCash merchant; the customer’s reference (e.g. student number) goes with the payment." />
      <Card title="Schools">
        {!v ? (
          <p className="muted">{error ?? 'Loading…'}</p>
        ) : (
          <form onSubmit={save} noValidate>
            <Field label="Schools that aren’t listed" hint="When on, customers can also type the merchant code of a school that isn’t in this list (with a free-text reference).">
              {(p) => (
                <select {...p} value={v.allowOtherMerchants ? 'on' : 'off'} onChange={(e) => setV({ ...v, allowOtherMerchants: e.target.value === 'on' })}>
                  <option value="on">Allowed</option>
                  <option value="off">Only listed schools</option>
                </select>
              )}
            </Field>
            {v.schools.length === 0 && <p className="muted">No schools yet.</p>}
            {v.schools.map((s, i) => (
              <div key={i} className="panel" style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                <div className="grid-2">
                  <Field label="School name">{(p) => <input {...p} value={s.name} onChange={(e) => set(i, { name: e.target.value })} />}</Field>
                  <Field label="Merchant code" hint="The school’s EcoCash merchant code">{(p) => <input {...p} value={s.code} onChange={(e) => set(i, { code: e.target.value })} />}</Field>
                  <Field label="Town">{(p) => <input {...p} value={s.town ?? ''} onChange={(e) => set(i, { town: e.target.value })} />}</Field>
                  <Field label="Reference is called" hint='What the school calls it, e.g. "Student number"'>{(p) => <input {...p} value={s.referenceLabel} onChange={(e) => set(i, { referenceLabel: e.target.value })} />}</Field>
                  <Field label="Hint for customers" hint="e.g. On the fees statement, e.g. LHS-0931">{(p) => <input {...p} value={s.referenceHint ?? ''} onChange={(e) => set(i, { referenceHint: e.target.value })} />}</Field>
                  <Field label="Reference pattern (optional)" hint="A regular expression the reference must match, e.g. ^LHS-\d{4}$">{(p) => <input {...p} value={s.referencePattern ?? ''} onChange={(e) => set(i, { referencePattern: e.target.value })} />}</Field>
                </div>
                <label className="check" style={{ display: 'inline-flex', marginRight: 16 }}>
                  <input type="checkbox" checked={s.enabled} onChange={(e) => set(i, { enabled: e.target.checked })} /> Shown in the app
                </label>
                <button type="button" className="btn btn-ghost" onClick={() => setV({ ...v, schools: v.schools.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            ))}
            <div className="dialog-foot">
              <button type="button" className="btn" onClick={() => setV({ ...v, schools: [...v.schools, blank()] })}>Add a school</button>
              <WriteButton type="submit" variant="primary" busy={busy}>Save schools</WriteButton>
            </div>
          </form>
        )}
      </Card>
    </>
  )
}
