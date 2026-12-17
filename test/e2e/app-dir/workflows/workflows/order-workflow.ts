import { createWebhook } from 'workflow'
import { Order } from './order-model'
import { applyDiscount, generateReceipt } from './order-steps'
import { safeAdd } from './shared'

export async function processOrderWorkflow(
  id: string,
  amount: number,
  discountPct: number
) {
  'use workflow'
  const fee = safeAdd(2, 3)

  async function addHandlingFee(base: number) {
    'use step'
    return base + fee
  }

  const initial = new Order(id, amount, 'USD')
  const discounted = await applyDiscount(initial, discountPct)
  const finalAmount = await addHandlingFee(discounted.amount)
  const finalOrder = new Order(discounted.id, finalAmount, discounted.currency)
  const receipt = await generateReceipt(finalOrder)

  return {
    id: finalOrder.id,
    finalAmount: finalOrder.amount,
    formatted: finalOrder.format(),
    receipt,
  }
}

export async function approvalWorkflow(expectedApprover: string) {
  'use workflow'
  const webhook = createWebhook()
  const req = await webhook
  const body = (await req.json()) as { approved: boolean; by?: string }
  return {
    token: webhook.token,
    approved: body.approved,
    by: body.by ?? expectedApprover,
  }
}
