// The micro loans lending partner (a licensed bank or MFI). The partner decides and funds each loan; EcoCash Super
// App sends the application (with the borrower's consent, a summary of their wallet activity) and records the
// result. MockLender stands in until the partner and its API are chosen: it approves within the suggested limit.

export interface LoanApplication {
  /** Our loan reference, for the partner's records. */
  reference: string
  msisdn: string
  fullName: string
  idNumber: string | null
  productCode: string
  amountCents: number
  feeCents: number
  termDays: number
  /** What the borrower agreed to share: the wallet activity summary behind the suggested limit. */
  walletSummary: { score: number; suggestedLimitCents: number; factors: string[]; walletAgeDays: number; inflow90dCents: number; payments90d: number; kycTier: number }
}

export type LenderDecision = { approved: true; partnerRef: string } | { approved: false; reason: string }

export interface LenderGateway {
  readonly name: string
  /** Decides the application. When approved, the partner releases the money into the borrower's EcoCash wallet. */
  apply(a: LoanApplication): Promise<LenderDecision>
  /** Tells the partner about a repayment collected from the borrower's wallet. */
  repaid(partnerRef: string, amountCents: number, reference: string): Promise<void>
}

export class MockLender implements LenderGateway {
  readonly name = 'stand-in'
  private seq = 0
  async apply(a: LoanApplication): Promise<LenderDecision> {
    if (a.amountCents > a.walletSummary.suggestedLimitCents) return { approved: false, reason: 'The amount is more than the partner can lend you right now' }
    this.seq++
    return { approved: true, partnerRef: `PTN-${Date.now()}-${this.seq}` }
  }
  async repaid() {}
}
