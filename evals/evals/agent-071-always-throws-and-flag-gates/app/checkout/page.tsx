import { formatDiscountCode } from '@/lib/discount'

export default function CheckoutPage() {
  const label = formatDiscountCode('')
  return <main>Discount: {label}</main>
}
