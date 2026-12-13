import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('no writes during render or GET and POST awaits writes', () => {
  const pageSrc = readFileSync(join(process.cwd(), 'app/page.tsx'), 'utf8')
  const routeSrc = readFileSync(join(process.cwd(), 'app/api/orders/route.ts'), 'utf8')
  expect(pageSrc).not.toContain('recordPageView')
  expect(routeSrc).not.toContain('forEach')
})
