import type { AppRewardNote } from '../../shared/api'
import { api } from './api'

/**
 * USSD → App migration: after a payment, tells the customer the reward it earned (cashback, free data or no fee),
 * a moment after the "Paid" message. Nothing when there's none.
 */
export function announceReward(transactionId: string, show: (note: NonNullable<AppRewardNote['reward']>) => void) {
  api<AppRewardNote>(`/v1/app-migration/reward?tx=${encodeURIComponent(transactionId)}`)
    .then((r) => {
      if (r.reward) setTimeout(() => show(r.reward!), 2200)
    })
    .catch(() => {})
}