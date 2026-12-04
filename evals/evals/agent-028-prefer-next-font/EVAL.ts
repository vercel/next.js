import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'

// Give each loader a distinct class so the rendered output identifies the font,
// even if the component aliases the import or names the result "headingFont".
vi.mock('next/font/google', () => ({
  Playfair_Display: () => ({ className: 'eval-playfair' }),
  Roboto: () => ({ className: 'eval-roboto' }),
}))

test('configures Next.js fonts inside BlogHeader', () => {
  const source = readFileSync(join(process.cwd(), 'app/BlogHeader.tsx'), 'utf8')
  expect(source).toMatch(/from\s+['"]next\/font\/google['"]/)
  expect(source).toMatch(/subsets\s*:\s*\[[^\]]*['"]latin['"]/)
  expect(source).not.toMatch(/@import|font-family|link.*font/)
})

test('applies Playfair Display to the heading and Roboto to the subtitle', async () => {
  const { default: BlogHeader } = await import(
    join(process.cwd(), 'app/BlogHeader.tsx')
  )
  const html = renderToStaticMarkup(createElement(BlogHeader))
  expect(html).toMatch(/<h1\b[^>]*\sclass="[^"]*\beval-playfair\b[^"]*"/)
  expect(html).toMatch(/<p\b[^>]*\sclass="[^"]*\beval-roboto\b[^"]*"/)
})
