import { expect, test } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

test('public page has ThemeProvider and form action wiring is clean', () => {
  const publicSrc = readFileSync(join(process.cwd(), 'app/public/page.tsx'), 'utf8')
  const actionsSrc = readFileSync(join(process.cwd(), 'lib/actions.ts'), 'utf8')
  const formSrc = readFileSync(join(process.cwd(), 'components/profile-form.tsx'), 'utf8')
  expect(publicSrc).toContain('ThemeProvider')
  expect(actionsSrc).toContain('billingZip')
  expect(formSrc).not.toContain('Promise.all')
})
