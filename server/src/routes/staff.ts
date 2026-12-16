// Portal › Staff accounts (admins only): portal accounts for ETL staff, including EcoSure staff who see EcoSure only.
// A new account (or a reset) gets a random password shown once; staff change it after signing in.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { StaffAccount, StaffCreated } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound } from '../errors'
import { authAdmin, parse, zId } from '../http'
import { hashSecret, newId, randomPassword } from '../lib/crypto'
import { iso, isoOrNull } from '../lib/time'
import { audit } from './admin'

interface StaffRow {
  id: string; email: string; name: string; role: StaffAccount['role']; created_at: Date; disabled_at: Date | null; last_sign_in: Date | null
}

const toStaff = (r: StaffRow): StaffAccount => ({
  id: r.id, email: r.email, name: r.name, role: r.role, createdAt: iso(r.created_at), lastSignInAt: isoOrNull(r.last_sign_in), disabledAt: isoOrNull(r.disabled_at),
})

async function listStaff(q: Queryable): Promise<StaffAccount[]> {
  const rows = await q.query<StaffRow>(
    `SELECT a.id, a.email, a.name, a.role, a.created_at, a.disabled_at,
       (SELECT max(e.created_at) FROM auth_events e WHERE e.admin_id = a.id AND e.kind = 'login') AS last_sign_in
     FROM admins a ORDER BY (a.disabled_at IS NULL) DESC, a.role, lower(a.name)`,
  )
  return rows.map(toStaff)
}

export async function staffRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authAdmin(ctx) }
  const adminsOnly = (role: string) => {
    if (role !== 'admin') throw forbidden('Only administrators manage staff accounts')
  }
  const zRole = z.enum(['admin', 'support', 'ecosure'])

  app.get('/admin/v1/staff', auth, async (req) => {
    adminsOnly(req.admin.role)
    return listStaff(ctx.db)
  })

  app.post('/admin/v1/staff', auth, async (req, reply): Promise<StaffCreated> => {
    adminsOnly(req.admin.role)
    const body = parse(z.object({ email: z.string().trim().toLowerCase().email().max(120), name: z.string().trim().min(2).max(80), role: zRole }), req.body)
    const [taken] = await ctx.db.query('SELECT 1 FROM admins WHERE lower(email) = $1', [body.email])
    if (taken) throw conflict('There is already a staff account with this email')
    const password = randomPassword()
    const { hash, salt } = await hashSecret(password)
    const id = newId()
    await ctx.db.tx(async (q) => {
      await q.query('INSERT INTO admins (id, email, name, role, password_hash, password_salt) VALUES ($1, $2, $3, $4, $5, $6)', [id, body.email, body.name, body.role, hash, salt])
      await audit(q, req.admin, 'staff.create', `admin:${id}`, `${body.email} · ${body.role}`)
    })
    reply.code(201)
    return { account: (await listStaff(ctx.db)).find((a) => a.id === id)!, password }
  })

  app.post('/admin/v1/staff/:id/reset-password', auth, async (req): Promise<StaffCreated> => {
    adminsOnly(req.admin.role)
    const { id } = parse(z.object({ id: zId }), req.params)
    const account = (await listStaff(ctx.db)).find((a) => a.id === id)
    if (!account) throw notFound('Staff account not found')
    if (account.disabledAt) throw new AppError('CONFLICT', 'This account is closed')
    const password = randomPassword()
    const { hash, salt } = await hashSecret(password)
    await ctx.db.tx(async (q) => {
      await q.query('UPDATE admins SET password_hash = $2, password_salt = $3, failed_logins = 0, locked_until = NULL WHERE id = $1', [id, hash, salt])
      await q.query('DELETE FROM admin_sessions WHERE admin_id = $1', [id])
      await audit(q, req.admin, 'staff.reset_password', `admin:${id}`, account.email)
    })
    return { account, password }
  })

  app.post('/admin/v1/staff/:id/disable', auth, async (req) => {
    adminsOnly(req.admin.role)
    const { id } = parse(z.object({ id: zId }), req.params)
    if (id === req.admin.id) throw new AppError('VALIDATION', "You can't close your own account")
    await ctx.db.tx(async (q) => {
      const done = await q.query<{ email: string }>('UPDATE admins SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL RETURNING email', [id])
      if (!done.length) throw notFound('Open staff account not found')
      await q.query('DELETE FROM admin_sessions WHERE admin_id = $1', [id])
      await audit(q, req.admin, 'staff.disable', `admin:${id}`, done[0].email)
    })
    return listStaff(ctx.db)
  })
}
