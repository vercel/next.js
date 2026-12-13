import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('unused billingToken prop is removed from UserBadge call', () => {
  const cardSrc = readFileSync(join(process.cwd(), 'components/profile-card.tsx'), 'utf8')
  expect(cardSrc).not.toContain('billingToken')
})
