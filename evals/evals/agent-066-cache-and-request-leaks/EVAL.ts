import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('shared cache does not read headers or accept request-scoped viewer', () => {
  const cacheSrc = readFileSync(join(process.cwd(), 'lib/cache.ts'), 'utf8')
  const pageSrc = readFileSync(join(process.cwd(), 'app/page.tsx'), 'utf8')
  expect(cacheSrc).not.toContain('getRequestLocale')
  expect(pageSrc).not.toContain('getSharedBanner(viewer)')
})
