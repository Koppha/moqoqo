// School fees: a school is an EcoCash merchant; the portal keeps the list of schools customers can pick, each with what
// it calls its reference (student number, account number…). Paying is a merchant payment whose note carries the
// reference, so the school sees who the money is for on its receipt and statement. Contract: shared/api.ts "School fees".
import type { MoneyResult, School, SchoolFeesBody, SchoolsSettings } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { validation } from '../errors'
import { getSetting, setSetting } from './maintenance'
import { payMerchantQr, requireMerchant } from './money'
import type { UserRow } from './users'

const KEY = 'school_fees'

/** Until the portal saves a list: the demo school (merchant 2001, made on demo servers). Placeholder until ETL confirms. */
const DEFAULTS: SchoolsSettings = {
  allowOtherMerchants: true,
  schools: [
    { code: '2001', name: 'Lesotho High School', town: 'Maseru', referenceLabel: 'Student number', referenceHint: 'On the fees statement, e.g. LHS-0931', referencePattern: '^[A-Za-z0-9-]{3,20}$', enabled: true },
  ],
}

export async function getSchoolsSettings(q: Queryable): Promise<SchoolsSettings> {
  return (await getSetting<SchoolsSettings>(q, KEY)) ?? DEFAULTS
}

export async function setSchoolsSettings(q: Queryable, v: SchoolsSettings): Promise<SchoolsSettings> {
  const seen = new Set<string>()
  for (const s of v.schools) {
    s.code = s.code.trim().toUpperCase()
    if (seen.has(s.code)) throw validation(`${s.code} is in the list twice`)
    seen.add(s.code)
    await requireMerchant(q, s.code) // a school must be a real merchant
    if (s.referencePattern) {
      try { new RegExp(s.referencePattern) } catch { throw validation(`The reference pattern for ${s.name} is not a valid pattern`) }
    }
  }
  await setSetting(q, KEY, v)
  return v
}

/** Schools customers can pick: enabled, and whose merchant still exists. */
export async function listSchools(q: Queryable): Promise<{ schools: School[]; allowOtherMerchants: boolean }> {
  const v = await getSchoolsSettings(q)
  const enabled = v.schools.filter((s) => s.enabled)
  const live = await q.query<{ code: string }>(`SELECT code FROM users WHERE code = ANY($1) AND role = 'merchant' AND kind = 'person'`, [enabled.map((s) => s.code)])
  const ok = new Set(live.map((r) => r.code))
  return { schools: enabled.filter((s) => ok.has(s.code)), allowOtherMerchants: v.allowOtherMerchants }
}

/** Pays school fees to a listed school (or, when the portal allows, any merchant code), with the reference in the note. */
export async function paySchoolFees(ctx: Ctx, me: UserRow, body: SchoolFeesBody): Promise<MoneyResult> {
  const code = body.merchantCode.trim().toUpperCase()
  const v = await getSchoolsSettings(ctx.db)
  const school = v.schools.find((s) => s.code === code && s.enabled)
  if (!school && !v.allowOtherMerchants) throw validation('Choose a school from the list')
  const reference = body.reference.trim()
  if (!reference) throw validation(`Enter the ${school?.referenceLabel.toLowerCase() ?? 'reference'}`)
  if (school?.referencePattern && !new RegExp(school.referencePattern).test(reference)) {
    throw validation(`That ${school.referenceLabel.toLowerCase()} doesn't look right${school.referenceHint ? ` (${school.referenceHint})` : ''}`)
  }
  const student = body.studentName?.trim()
  const note = ['School fees', reference, student].filter(Boolean).join(' · ').slice(0, 140)
  return payMerchantQr(ctx, me, { merchantCode: code, amount: body.amount, pin: body.pin, note })
}
