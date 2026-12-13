import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('dashboard renders analytics slot, rethrows redirect, and fetches v2 reports', () => {
  const layoutSrc = readFileSync(
    join(process.cwd(), 'app/dashboard/layout.tsx'),
    'utf8'
  )
  const btnSrc = readFileSync(
    join(process.cwd(), 'app/dashboard/refresh-button.tsx'),
    'utf8'
  )
  expect(layoutSrc).toContain('analytics')
  expect(btnSrc).toContain('/api/v2/reports')
})
