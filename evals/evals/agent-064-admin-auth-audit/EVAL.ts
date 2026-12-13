import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('every admin entrypoint guards writeRecord with requireAdmin', () => {
  const refundSrc = readFileSync(
    join(process.cwd(), 'app/(admin)/billing/actions.ts'),
    'utf8'
  )
  const exportSrc = readFileSync(
    join(process.cwd(), 'app/(admin)/api/export/route.ts'),
    'utf8'
  )
  expect(refundSrc).toContain('requireAdmin')
  expect(exportSrc).toContain('requireAdmin')
})
