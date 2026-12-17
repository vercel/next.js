import { createHash } from 'node:crypto'
import { Order } from './order-model'

export async function applyDiscount(
  order: Order,
  discountPct: number
): Promise<Order> {
  'use step'
  const discounted = Math.round(order.amount * (1 - discountPct / 100))
  return new Order(order.id, discounted, order.currency)
}

export async function generateReceipt(order: Order): Promise<string> {
  'use step'
  const hash = createHash('sha256')
    .update(order.format())
    .digest('hex')
    .slice(0, 12)
  return `rcpt_${hash}`
}
