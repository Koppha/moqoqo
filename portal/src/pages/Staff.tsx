import { useState, type FormEvent } from 'react'
import { ADMIN_ROLE_LABEL, type AdminRole, type StaffAccount, type StaffCreated } from '../../../shared/api'
import { api, errorMessage } from '../api'
import { useAuth } from '../auth'
import { Dialog } from '../components/Dialog'
import { useToast } from '../components/Toast'
import { Button, Card, Field, ListState, PageHeader } from '../components/ui'
import { formatMaseru } from '../time'
import { useAsync } from '../useAsync'

const ROLE_HINT: Record<AdminRole, string> = {
  admin: 'Everything in the portal, including staff accounts.',
  support: 'Sees everything, changes nothing.',
  ecosure: 'EcoSure only: claims, quotes, policies, the catalogue and EcoSure’s numbers. Nothing else in EcoCash.',
}

/** The one-time password after creating an account or resetting one. */
function PasswordDialog({ created, onClose }: { created: StaffCreated; onClose: () => void }) {
  return (
    <Dialog title="Password for the first sign-in" description={`${created.account.name} · ${created.account.email}`} onClose={onClose} size="sm">
      <p>Give this password to {created.account.name} in person or by phone. It is shown only once.</p>
      <p className="mono" style={{ fontSize: 20, userSelect: 'all' }}>
        {created.password}
      </p>
      <div className="dialog-foot">
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </Dialog>
  )
}

function NewStaffDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (c: StaffCreated) => void }) {
  const [v, setV] = useState<{ email: string; name: string; role: AdminRole }>({ email: '', name: '', role: 'ecosure' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onCreated(await api.staff.create({ email: v.email.trim(), name: v.name.trim(), role: v.role }))
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }
  return (
    <Dialog title="New staff account" onClose={busy ? () => {} : onClose} size="sm">
      <form onSubmit={submit} noValidate>
        <Field label="Name">{(p) => <input {...p} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} data-autofocus />}</Field>
        <Field label="Work email">{(p) => <input {...p} type="email" value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} />}</Field>
        <Field label="Role" hint={ROLE_HINT[v.role]}>
          {(p) => (
            <select {...p} value={v.role} onChange={(e) => setV({ ...v, role: e.target.value as AdminRole })}>
              {(['ecosure', 'support', 'admin'] as AdminRole[]).map((r) => (
                <option key={r} value={r}>
                  {ADMIN_ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          )}
        </Field>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-foot">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            Create account
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

export function StaffPage() {
  const { admin } = useAuth()
  const toast = useToast()
  const list = useAsync(() => api.staff.list(), [])
  const [rows, setRows] = useState<StaffAccount[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [created, setCreated] = useState<StaffCreated | null>(null)
  const view = rows ?? list.data

  const reset = async (a: StaffAccount) => {
    if (!window.confirm(`Reset ${a.name}'s password? They are signed out and need the new password.`)) return
    try {
      setCreated(await api.staff.resetPassword(a.id))
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }
  const close = async (a: StaffAccount) => {
    if (!window.confirm(`Close ${a.name}'s account? They are signed out and can't sign in again.`)) return
    try {
      setRows(await api.staff.disable(a.id))
      toast.success(`${a.name}'s account is closed.`)
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <>
      <PageHeader
        title="Staff accounts"
        subtitle="Who can sign in to this portal and what they can do. EcoSure staff see EcoSure only."
        actions={
          admin?.role === 'admin' ? (
            <Button variant="primary" onClick={() => setAdding(true)}>
              New staff account
            </Button>
          ) : undefined
        }
      />
      <Card>
        <ListState loading={list.loading && !view} error={list.error} data={view} onRetry={list.reload} isEmpty={(d) => d.length === 0} emptyTitle="No staff accounts">
          {(d) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Role</th>
                    <th scope="col">Last sign-in</th>
                    <th scope="col">Status</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <div>{a.name}</div>
                        <div className="muted small">{a.email}</div>
                      </td>
                      <td>
                        <span className="chip chip-neutral">{ADMIN_ROLE_LABEL[a.role]}</span>
                      </td>
                      <td className="small">{a.lastSignInAt ? formatMaseru(a.lastSignInAt) : <span className="muted">Never</span>}</td>
                      <td>{a.disabledAt ? <span className="chip chip-cancelled">Closed</span> : <span className="chip chip-ok">Open</span>}</td>
                      <td className="nowrap">
                        {!a.disabledAt && a.id !== admin?.id && (
                          <>
                            <Button size="sm" onClick={() => reset(a)}>
                              Reset password
                            </Button>{' '}
                            <Button size="sm" variant="danger" onClick={() => close(a)}>
                              Close
                            </Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ListState>
      </Card>
      {adding && (
        <NewStaffDialog
          onClose={() => setAdding(false)}
          onCreated={(c) => {
            setAdding(false)
            setCreated(c)
            setRows(null)
            list.reload()
          }}
        />
      )}
      {created && <PasswordDialog created={created} onClose={() => setCreated(null)} />}
    </>
  )
}
