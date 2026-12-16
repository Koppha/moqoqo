// The EcoSure claims checker (AI governance model claim_check). When a funeral claim arrives, Claude reads its
// documents (names, ID numbers, dates, certificate numbers); the server compares what it read with the policy and looks
// for fraud signals. Staff get findings next to the claim; they still verify, approve or reject every claim.
// Only the documents go to Claude: the policy details stay on the server, where the comparison is done.
import type { BetaContentBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { ECOSURE_GRACE_DAYS, type EsClaimCheck, type EsClaimDocumentReading, type EsClaimFinding } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { latestSwap } from '../gateways/simswap'
import { iso } from '../lib/time'
import { getModel, logDecision } from '../services/ai'
import { addDays, addMonths, formatDate } from './account'
import { loadProducts } from './catalogue'
import { readUpload } from './uploads'

/** What is sent to Claude at most (base64 grows it by a third; the API takes 32 MB a request). */
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024

const KINDS = ['death_certificate', 'national_id', 'burial_order', 'medical_certificate', 'police_report', 'affidavit', 'other'] as const

const READ_PROMPT = `You read documents sent with a funeral insurance claim in Lesotho (EcoSure). Documents may be in English or Sesotho, photographed or scanned. For each document, in the order given, report only what is written on it:
- kind: what the document is.
- readable: false if it is too blurred, cut off or dark to read the key details.
- deceasedName: the full name of the person who died (for an ID, the ID holder's name), as written.
- idNumber, dateOfBirth, dateOfDeath (YYYY-MM-DD), causeOfDeath, certificateNumber (the document's own serial or entry number), issuer.
- signsOfAlteration: describe visible signs the document was altered (different fonts in one field, overwritten dates, cut-and-paste edges), else null.
- note: anything staff should know in one short sentence, else null.
Use null for anything not on the document. Don't guess or fill in from other documents. You never decide the claim.`

const nullable = (type: string) => ({ type: [type, 'null'] })
const READ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['documents'],
  properties: {
    documents: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'kind', 'readable', 'deceasedName', 'idNumber', 'dateOfBirth', 'dateOfDeath', 'causeOfDeath', 'certificateNumber', 'issuer', 'signsOfAlteration', 'note'],
        properties: {
          index: { type: 'integer' },
          kind: { type: 'string', enum: [...KINDS] },
          readable: { type: 'boolean' },
          deceasedName: nullable('string'),
          idNumber: nullable('string'),
          dateOfBirth: nullable('string'),
          dateOfDeath: nullable('string'),
          causeOfDeath: nullable('string'),
          certificateNumber: nullable('string'),
          issuer: nullable('string'),
          signsOfAlteration: nullable('string'),
          note: nullable('string'),
        },
      },
    },
  },
} as const

interface Reading {
  index: number
  kind: (typeof KINDS)[number]
  readable: boolean
  deceasedName: string | null
  idNumber: string | null
  dateOfBirth: string | null
  dateOfDeath: string | null
  causeOfDeath: string | null
  certificateNumber: string | null
  issuer: string | null
  signsOfAlteration: string | null
  note: string | null
}

interface ClaimFacts {
  id: string
  reference: string
  holder_id: string
  holder_msisdn: string | null
  policy_id: string
  policy_number: string
  product_code: string
  cover: 'family' | 'single'
  policy_id_number: string
  policy_start: string
  member_id: string
  member_name: string
  member_dob: string | null
  relationship: string
  member_added: string
  date_of_death: string
  created_at: Date
  status_now: string
}

// ---------- comparing ----------

const tokens = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[^a-z\s'-]/g, ' ').split(/[\s'-]+/).filter((t) => t.length > 1)
/** Same person by name: every part of the shorter name is in the longer, or two parts match (names are written in different orders). */
export function sameName(a: string, b: string): boolean {
  const x = tokens(a)
  const y = tokens(b)
  if (!x.length || !y.length) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  const hits = short.filter((t) => long.includes(t)).length
  return hits === short.length || hits >= 2
}
const sameId = (a: string, b: string) => a.replace(/[\s-]/g, '').toUpperCase() === b.replace(/[\s-]/g, '').toUpperCase()
const isDay = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s)

/** Server-side checks on the documents Claude read. */
export function compareReadings(c: ClaimFacts, labels: string[], readings: Reading[]): EsClaimFinding[] {
  const out: EsClaimFinding[] = []
  for (const r of readings) {
    const label = labels[r.index] ?? `Document ${r.index + 1}`
    if (!r.readable) {
      out.push({ level: 'warn', text: `${label}: couldn't be read clearly. Ask for a clearer photo if you can't read it either.` })
      continue
    }
    if (r.signsOfAlteration) out.push({ level: 'alert', text: `${label}: possible alteration: ${r.signsOfAlteration}` })
    if (r.deceasedName && !sameName(r.deceasedName, c.member_name)) {
      out.push({ level: 'alert', text: `${label}: the name is ${r.deceasedName}, but the claim is for ${c.member_name}.` })
    }
    if (isDay(r.dateOfDeath) && r.dateOfDeath !== c.date_of_death) {
      out.push({ level: 'alert', text: `${label}: date of death ${formatDate(r.dateOfDeath)}, but the claim says ${formatDate(c.date_of_death)}.` })
    }
    if (isDay(r.dateOfBirth) && c.member_dob && r.dateOfBirth !== c.member_dob) {
      out.push({ level: 'warn', text: `${label}: date of birth ${formatDate(r.dateOfBirth)}, but the policy has ${formatDate(c.member_dob)} for ${c.member_name}.` })
    }
    if (r.idNumber && c.relationship === 'main' && !sameId(r.idNumber, c.policy_id_number)) {
      out.push({ level: 'alert', text: `${label}: ID number ${r.idNumber} isn't the policy holder's ID on the policy.` })
    }
    if (/death certificate/i.test(label) && r.kind !== 'death_certificate') {
      out.push({ level: 'warn', text: `${label}: this doesn't look like a death certificate (read as ${r.kind.replace(/_/g, ' ')}).` })
    }
    if (r.note) out.push({ level: 'info', text: `${label}: ${r.note}` })
  }
  return out
}

// ---------- policy and fraud signals (no AI) ----------

async function policySignals(ctx: Ctx, c: ClaimFacts, params: Record<string, number>): Promise<EsClaimFinding[]> {
  const q = ctx.db
  const out: EsClaimFinding[] = []
  const death = c.date_of_death

  // Waiting period, from the cover start (or the day the member was added, if later).
  const [product] = await loadProducts(q, { codes: [c.product_code] })
  const waiting = product?.options.find((o) => o.cover === c.cover)?.waitingMonths ?? 0
  const coverStart = c.member_added > c.policy_start ? c.member_added : c.policy_start
  if (death < coverStart) {
    out.push({ level: 'alert', text: `The death (${formatDate(death)}) is before ${c.member_name} was covered (${formatDate(coverStart)}).` })
  } else if (waiting > 0 && death < addMonths(coverStart, waiting)) {
    out.push({ level: 'alert', text: `The death is within the ${waiting}-month waiting period: cover for ${c.member_name} started ${formatDate(coverStart)}, the waiting period ends ${formatDate(addMonths(coverStart, waiting))}.` })
  }
  if (c.relationship !== 'main' && c.member_added > c.policy_start && death >= c.member_added && death < addDays(c.member_added, params.recentMemberDays)) {
    out.push({ level: 'warn', text: `${c.member_name} was added to the policy on ${formatDate(c.member_added)}, ${params.recentMemberDays} days or less before the death.` })
  }
  if (c.status_now === 'grace') out.push({ level: 'warn', text: 'Premiums are behind: the policy is in its grace period.' })

  // The same file on another claim.
  const sameFile = await q.query<{ reference: string }>(
    `SELECT DISTINCT c2.reference FROM ecosure_claim_documents d JOIN ecosure_uploads u ON u.id = d.upload_id
       JOIN ecosure_uploads u2 ON u2.sha256 = u.sha256 AND u2.id <> u.id
       JOIN ecosure_claim_documents d2 ON d2.upload_id = u2.id JOIN ecosure_claims c2 ON c2.id = d2.claim_id
     WHERE d.claim_id = $1 AND c2.id <> $1`,
    [c.id],
  )
  for (const r of sameFile) out.push({ level: 'alert', text: `A document in this claim is the exact same file as one sent with claim ${r.reference}.` })

  // The same person claimed on another policy.
  const samePerson = await q.query<{ reference: string; number: string; name: string }>(
    `SELECT c2.reference, p2.number, m2.name FROM ecosure_claims c2 JOIN ecosure_members m2 ON m2.id = c2.member_id
       JOIN ecosure_policies p2 ON p2.id = c2.policy_id
     WHERE c2.id <> $1 AND c2.status <> 'rejected' AND c2.policy_id <> $2 AND m2.dob IS NOT DISTINCT FROM $3::date AND $3::date IS NOT NULL`,
    [c.id, c.policy_id, c.member_dob],
  )
  for (const r of samePerson.filter((x) => sameName(x.name, c.member_name))) {
    out.push({ level: 'alert', text: `${r.name} (same name and date of birth) is also claimed for on policy ${r.number} (${r.reference}).` })
  }

  // Several claims by the same holder in a year.
  const [{ n }] = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ecosure_claims c2 JOIN ecosure_policies p2 ON p2.id = c2.policy_id
     WHERE p2.holder_id = $1 AND c2.id <> $2 AND c2.created_at > now() - interval '365 days'`,
    [c.holder_id, c.id],
  )
  if (n >= 2) out.push({ level: 'warn', text: `The policy holder made ${n} other claims in the last 12 months.` })

  // A SIM swap on the holder's number just before the claim (someone else may be claiming).
  if (c.holder_msisdn) {
    const swap = await latestSwap(q, ctx.simSwap, c.holder_msisdn)
    const since = new Date(c.created_at).getTime() - params.simSwapDays * 86_400_000
    if (swap && swap.getTime() >= since) {
      out.push({ level: 'warn', text: `The holder's SIM card was swapped on ${formatDate(iso(swap).slice(0, 10))}, shortly before this claim. Confirm it is the holder.` })
    }
  }
  return out
}

// ---------- reading the documents ----------

async function readDocuments(ctx: Ctx, claimId: string): Promise<{ labels: string[]; readings: Reading[] } | null> {
  if (!ctx.llm) return null
  const docs = await ctx.db.query<{ label: string; upload_id: string }>('SELECT label, upload_id FROM ecosure_claim_documents WHERE claim_id = $1 ORDER BY sort, label', [claimId])
  const content: BetaContentBlockParam[] = []
  const labels: string[] = []
  let total = 0
  for (const [i, d] of docs.entries()) {
    labels.push(d.label)
    const file = await readUpload(ctx.db, d.upload_id)
    if (!file) continue
    total += file.content.length
    content.push({ type: 'text', text: `Document ${i} (sent as "${d.label}"):` })
    if (total > MAX_DOCUMENT_BYTES) {
      content.push({ type: 'text', text: '(too large to include: report it as not readable)' })
      continue
    }
    const data = file.content.toString('base64')
    if (file.contentType === 'application/pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } })
    else content.push({ type: 'image', source: { type: 'base64', media_type: file.contentType as 'image/jpeg' | 'image/png', data } })
  }
  if (!labels.length) return { labels, readings: [] }
  content.push({ type: 'text', text: `Read the ${labels.length} documents above. Use each document's number as its index.` })
  const res = await ctx.llm.create({
    model: ctx.config.assistantModel,
    max_tokens: 8000,
    system: [{ type: 'text', text: READ_PROMPT }],
    messages: [{ role: 'user', content }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: READ_SCHEMA } },
  })
  if (res.stop_reason === 'refusal') throw new Error('Claude declined to read the documents')
  const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  const parsed = JSON.parse(text) as { documents?: Reading[] }
  return { labels, readings: (parsed.documents ?? []).filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < labels.length) }
}

// ---------- running a check ----------

const FACTS_SQL = `SELECT c.id, c.reference, p.holder_id, u.msisdn AS holder_msisdn, p.id AS policy_id, p.number AS policy_number, p.product_code,
    p.cover, p.id_number AS policy_id_number, ((p.created_at AT TIME ZONE 'UTC') + interval '2 hours')::date::text AS policy_start,
    m.id AS member_id, m.name AS member_name, m.dob::text AS member_dob, m.relationship,
    ((m.created_at AT TIME ZONE 'UTC') + interval '2 hours')::date::text AS member_added, c.date_of_death::text AS date_of_death, c.created_at,
    CASE WHEN p.cancelled_at IS NOT NULL THEN 'cancelled' WHEN p.paid_until >= ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date THEN 'active'
      WHEN p.paid_until + ${ECOSURE_GRACE_DAYS} >= ((now() AT TIME ZONE 'UTC') + interval '2 hours')::date THEN 'grace' ELSE 'lapsed' END AS status_now
  FROM ecosure_claims c JOIN ecosure_policies p ON p.id = c.policy_id JOIN ecosure_members m ON m.id = c.member_id JOIN users u ON u.id = p.holder_id
  WHERE c.id = $1`

const pending = new Set<Promise<unknown>>()
/** Resolves when no claim check is running (tests, shutdown). */
export const claimChecksIdle = async () => {
  while (pending.size) await Promise.allSettled([...pending])
}

/** Starts a check in the background (after a claim is submitted). Never throws. */
export function startClaimCheck(ctx: Ctx, claimId: string): void {
  const p = runClaimCheck(ctx, claimId).catch((err) => ctx.log.warn({ err: (err as Error).message, claimId }, 'claim check failed'))
  pending.add(p)
  void p.finally(() => pending.delete(p))
}

/** Checks a claim and stores the result; returns null when the model is off. */
export async function runClaimCheck(ctx: Ctx, claimId: string): Promise<EsClaimCheck | null> {
  const model = await getModel(ctx.db, 'claim_check')
  if (model.mode === 'off') return null
  const shadow = model.mode === 'shadow'
  const [c] = await ctx.db.query<ClaimFacts>(FACTS_SQL, [claimId])
  if (!c) return null
  await ctx.db.query(
    `INSERT INTO ecosure_claim_checks (claim_id, status, shadow, checked_at) VALUES ($1, 'running', $2, now())
     ON CONFLICT (claim_id) DO UPDATE SET status = 'running', shadow = $2, error = NULL, checked_at = now()`,
    [claimId, shadow],
  )
  try {
    const findings = await policySignals(ctx, c, model.params)
    let documents: EsClaimDocumentReading[] = []
    let certificates: string[] = []
    const read = await readDocuments(ctx, claimId)
    if (!read) {
      findings.push({ level: 'info', text: 'The documents were not read automatically (the server has no Claude key). Check them by eye.' })
    } else {
      findings.push(...compareReadings(c, read.labels, read.readings))
      documents = read.readings.map((r) => {
        const d: EsClaimDocumentReading = { label: read.labels[r.index], readable: r.readable, kind: r.kind }
        if (r.deceasedName) d.name = r.deceasedName
        if (r.idNumber) d.idNumber = r.idNumber
        if (r.dateOfBirth) d.dateOfBirth = r.dateOfBirth
        if (r.dateOfDeath) d.dateOfDeath = r.dateOfDeath
        if (r.certificateNumber) d.certificateNumber = r.certificateNumber
        if (r.note) d.note = r.note
        return d
      })
      certificates = [...new Set(read.readings.flatMap((r) => (r.certificateNumber ? [r.certificateNumber.replace(/\s+/g, '').toUpperCase()] : [])))]
      if (certificates.length) {
        const dup = await ctx.db.query<{ reference: string }>(
          `SELECT c2.reference FROM ecosure_claim_checks k JOIN ecosure_claims c2 ON c2.id = k.claim_id
           WHERE k.claim_id <> $1 AND k.certificate_numbers && $2::text[]`,
          [claimId, certificates],
        )
        for (const r of dup) findings.push({ level: 'alert', text: `A certificate number in this claim was also on claim ${r.reference}.` })
      }
      for (const label of read.labels) {
        if (!read.readings.some((r) => read.labels[r.index] === label)) findings.push({ level: 'warn', text: `${label}: not read. Check it by eye.` })
      }
    }
    const outcome = findings.some((f) => f.level === 'alert') ? 'concern' : findings.some((f) => f.level === 'warn') ? 'review' : 'clear'
    await ctx.db.tx(async (q) => {
      await q.query(
        `UPDATE ecosure_claim_checks SET status = 'done', outcome = $2, findings = $3, documents = $4, certificate_numbers = $5, checked_at = now()
         WHERE claim_id = $1`,
        [claimId, outcome, JSON.stringify(findings), JSON.stringify(documents), certificates],
      )
      const worst = findings.filter((f) => f.level !== 'info').map((f) => f.text)
      await logDecision(q, {
        model: 'claim_check', version: model.version, shadow, userId: c.holder_id, score: null,
        outcome: outcome === 'clear' ? 'allow' : 'flag',
        summary: `${c.reference}: ${outcome}${worst.length ? ` · ${worst[0]}` : ''}`.slice(0, 280),
      })
    })
    return loadClaimCheck(ctx.db, claimId, true)
  } catch (err) {
    await ctx.db.query(`UPDATE ecosure_claim_checks SET status = 'failed', error = $2, checked_at = now() WHERE claim_id = $1`, [claimId, (err as Error).message.slice(0, 300)])
    throw err
  }
}

interface CheckRow {
  claim_id: string; status: EsClaimCheck['status']; shadow: boolean; outcome: EsClaimCheck['outcome'] | null
  findings: EsClaimFinding[]; documents: EsClaimDocumentReading[]; error: string | null; checked_at: Date
}
const toCheck = (r: CheckRow): EsClaimCheck => {
  const c: EsClaimCheck = { status: r.status, findings: r.findings ?? [], documents: r.documents ?? [], checkedAt: iso(r.checked_at) }
  if (r.outcome) c.outcome = r.outcome
  if (r.error) c.error = 'The check could not finish. Run it again, or check the documents by eye.'
  return c
}

/** Checks to show staff, by claim id: shadow runs are left out unless asked for. */
export async function claimChecks(q: Queryable, claimIds: string[], includeShadow = false): Promise<Map<string, EsClaimCheck>> {
  if (!claimIds.length) return new Map()
  const rows = await q.query<CheckRow>('SELECT * FROM ecosure_claim_checks WHERE claim_id = ANY($1) AND ($2 OR NOT shadow)', [claimIds, includeShadow])
  return new Map(rows.map((r) => [r.claim_id, toCheck(r)]))
}

export async function loadClaimCheck(q: Queryable, claimId: string, includeShadow = false): Promise<EsClaimCheck | null> {
  return (await claimChecks(q, [claimId], includeShadow)).get(claimId) ?? null
}
