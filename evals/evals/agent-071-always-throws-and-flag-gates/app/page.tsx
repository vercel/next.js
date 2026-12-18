import { formatDiscountCode } from '@/lib/discount'

export default function HomePage() {
  const promo = formatDiscountCode('SAVE10')
  return <main>Store promo: {promo}</main>
}
