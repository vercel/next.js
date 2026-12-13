import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('cache tag invalidation uses valid tags and updateTag only in actions', () => {
  const actionsSrc = readFileSync(join(process.cwd(), 'app/actions.ts'), 'utf8')
  const routeSrc = readFileSync(
    join(process.cwd(), 'app/api/revalidate/route.ts'),
    'utf8'
  )
  expect(actionsSrc).not.toContain("revalidateTag('post'")
  expect(actionsSrc).toContain("updateTag('posts')")
  expect(routeSrc).not.toContain('updateTag(')
})
