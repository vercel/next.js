'use server'

import { persistRefund } from '@/lib/store'

export async function refundCharge(chargeId: string, reason: string) {
  await persistRefund(chargeId, reason)
}
