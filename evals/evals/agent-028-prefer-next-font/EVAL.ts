import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'

const { parse, NodeType } = createRequire(import.meta.url)(
  'next/dist/compiled/node-html-parser'
)
const fontClasses = ['eval-playfair', 'eval-roboto']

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
  const header = parse(renderToStaticMarkup(createElement(BlogHeader)))

  function expectTextFont(selector: string, expected: string) {
    const element = header.querySelector(selector)
    expect(element?.text.trim(), `expected text in ${selector}`).toBeTruthy()

    // A font can be inherited from outside the element or overridden on a
    // span inside it. Check the nearest font class for each piece of text.
    for (const parent of [element, ...element.querySelectorAll('*')]) {
      for (const child of parent.childNodes) {
        if (child.nodeType !== NodeType.TEXT_NODE || !child.text.trim())
          continue
        const nearest = parent.closest('.eval-playfair, .eval-roboto')
        const fonts = fontClasses.filter((name) =>
          nearest?.classList.contains(name)
        )
        expect(fonts, `${selector}: ${child.text}`).toEqual([expected])
      }
    }
  }

  expectTextFont('h1', 'eval-playfair')
  expectTextFont('p', 'eval-roboto')
})
