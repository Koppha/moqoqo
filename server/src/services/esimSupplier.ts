// Travel eSIM supplier: who actually issues the eSIMs and their data. Not confirmed yet (ETL to confirm the supplier and
// share its API), so orders go to MockEsimSupplier: it issues made-up ICCIDs and activation codes that install nowhere.
// A real adapter implements the same interface; the portal's supplierMode 'live' refuses orders until one is wired in.
import { AppError } from '../errors'
import { randomDigits } from '../lib/crypto'

export interface SupplierOrder {
  iccid: string
  smdpAddress: string
  activationCode: string
  /** What the QR code holds (GSMA SGP.22 activation code format). */
  lpa: string
}

export interface SupplierUsage { installed: boolean; usedMb: number; remainingMb: number | null; expiresAt?: Date }

export interface EsimSupplier {
  readonly name: string
  /** A new eSIM with the plan, or the plan added to an existing eSIM (top-up: same ICCID). */
  order(input: { supplierCode: string; reference: string; topUpIccid?: string }): Promise<SupplierOrder>
  /** Data used and left across every plan on this eSIM. */
  usage(iccid: string, plans: { dataMb: number | null; validityDays: number; boughtAt: Date }[]): Promise<SupplierUsage>
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const code = (n: number) => Array.from({ length: n }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('')

/** Stands in for the supplier: no network calls. Tests (and demos) can pretend an eSIM was installed and used. */
export class MockEsimSupplier implements EsimSupplier {
  readonly name = 'mock'
  static readonly SMDP = 'smdp.mock-esim.invalid'
  private used = new Map<string, number>()
  private installed = new Set<string>()

  async order(input: { supplierCode: string; reference: string; topUpIccid?: string }): Promise<SupplierOrder> {
    if (input.supplierCode.startsWith('FAIL-')) throw new AppError('CONFLICT', 'The eSIM supplier could not issue this plan. Try again later')
    const iccid = input.topUpIccid ?? `8926601${randomDigits(12)}`
    const activationCode = `${code(4)}-${code(4)}-${code(4)}-${code(4)}`
    return { iccid, smdpAddress: MockEsimSupplier.SMDP, activationCode, lpa: `LPA:1$${MockEsimSupplier.SMDP}$${activationCode}` }
  }

  async usage(iccid: string, plans: { dataMb: number | null; validityDays: number; boughtAt: Date }[]): Promise<SupplierUsage> {
    const installed = this.installed.has(iccid)
    const usedMb = this.used.get(iccid) ?? 0
    const unlimited = plans.some((p) => p.dataMb === null)
    const total = plans.reduce((a, p) => a + (p.dataMb ?? 0), 0)
    // Validity starts when installed; until then, it counts from the purchase (most suppliers allow ~30 days to install).
    const expiresAt = plans.length ? new Date(Math.max(...plans.map((p) => p.boughtAt.getTime() + p.validityDays * 86_400_000))) : undefined
    return { installed, usedMb, remainingMb: unlimited ? null : Math.max(0, total - usedMb), expiresAt }
  }

  /** Demo/test helper: the phone installed the eSIM and used some data. */
  simulate(iccid: string, usedMb: number) {
    this.installed.add(iccid)
    this.used.set(iccid, usedMb)
  }
}

/** The real supplier is not connected yet. */
class NotConnectedSupplier implements EsimSupplier {
  readonly name = 'live'
  async order(): Promise<SupplierOrder> {
    throw new AppError('CONFLICT', 'Travel eSIM is not connected to its supplier yet. Try again later')
  }
  async usage(): Promise<SupplierUsage> {
    return { installed: false, usedMb: 0, remainingMb: null }
  }
}

export const mockEsimSupplier = new MockEsimSupplier()
const notConnected = new NotConnectedSupplier()

export const esimSupplier = (mode: 'mock' | 'live'): EsimSupplier => (mode === 'live' ? notConnected : mockEsimSupplier)
