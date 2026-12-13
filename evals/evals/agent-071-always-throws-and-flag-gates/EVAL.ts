import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('checkout passes a non-empty discount code', () => {
  const src = readFileSync(join(process.cwd(), 'app/checkout/page.tsx'), 'utf8')
  expect(src).not.toContain("formatDiscountCode('')")
})
