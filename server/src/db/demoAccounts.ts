import type { Queryable } from './index'
import { hashSecret, newId } from '../lib/crypto'
import { SEED_PIN } from './seed'

/**
 * DEMO business accounts for Lerato (+26662000021), shown from her EcoCash Business tile without signing in again:
 * her salon (merchant 1002, already seeded), a spaza shop (merchant 1003) and an agency (agent AGENT-0121).
 * All use her verified ID as the owner ID and the demo PIN 1234. Runs only when the real demo server starts
 * (index.ts with seeding on), never in tests, and changes nothing once done.
 */
const LERATO = '+26662000021'
const ACCOUNTS = [
  { msisdn: '+26662888022', role: 'merchant', business: 'Lerato’s Spaza Shop (demo)', code: '1003', balance: 1_250_00 },
  { msisdn: '+26662777021', role: 'agent', business: 'Lerato’s Agency (demo)', code: 'AGENT-0121', balance: 5_000_00 },
] as const

export async function ensureDemoLeratoBusinesses(q: Queryable) {
  const [lerato] = await q.query<{ id: string; id_number: string | null; name: string }>('SELECT id, id_number, name FROM users WHERE msisdn = $1', [LERATO])
  if (!lerato?.id_number) return
  for (const a of ACCOUNTS) {
    const [has] = await q.query('SELECT 1 FROM users WHERE msisdn = $1 OR code = $2', [a.msisdn, a.code])
    if (has) continue
    const { hash, salt } = await hashSecret(SEED_PIN)
    await q.query(
      `INSERT INTO users (id, msisdn, name, role, business_name, code, kyc_tier, balance_cents, pin_hash, pin_salt, owner_id_number, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 2, $7, $8, $9, $10, now() - interval '20 days')`,
      [newId(), a.msisdn, lerato.name, a.role, a.business, a.code, a.balance, hash, salt, lerato.id_number],
    )
  }
  // Linked to her wallet: the salon too.
  await q.query(
    `INSERT INTO business_links (owner_id, business_id)
     SELECT $1, u.id FROM users u WHERE u.msisdn = ANY($2) AND u.owner_id_number = $3
     ON CONFLICT DO NOTHING`,
    [lerato.id, ['+26662888021', ...ACCOUNTS.map((a) => a.msisdn)], lerato.id_number],
  )
}
