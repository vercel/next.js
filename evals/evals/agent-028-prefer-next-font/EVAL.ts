import { chromium, type Locator } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'
import {
  buildNextApp,
  startNextServer,
} from './__agent_eval__/next-test-utils.mjs'

test('configures Next.js fonts inside BlogHeader', () => {
  const source = readFileSync(join(process.cwd(), 'app/BlogHeader.tsx'), 'utf8')
  const file = ts.createSourceFile(
    'BlogHeader.tsx',
    source,
    ts.ScriptTarget.Latest
  )
  const imports = new Map<string, string>()
  const called = new Set<string>()
  for (const stmt of file.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      stmt.moduleSpecifier.text !== 'next/font/google'
    )
      continue
    const names = stmt.importClause?.namedBindings
    if (names && ts.isNamedImports(names)) {
      for (const name of names.elements) {
        imports.set(name.name.text, (name.propertyName ?? name.name).text)
      }
    }
  }
  // next/font requires loader calls in top-level variable declarations.
  for (const stmt of file.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const { initializer } of stmt.declarationList.declarations) {
      if (
        initializer &&
        ts.isCallExpression(initializer) &&
        ts.isIdentifier(initializer.expression)
      ) {
        const loader = imports.get(initializer.expression.text)
        if (loader) called.add(loader)
      }
    }
  }
  for (const loader of ['Playfair_Display', 'Roboto']) {
    expect(
      called.has(loader),
      `BlogHeader calls ${loader} from next/font/google`
    ).toBe(true)
  }
  expect(source).toMatch(/subsets\s*:\s*\[[^\]]*['"]latin['"]/)
  expect(source).not.toMatch(/https?:\/\/fonts\.(?:googleapis|gstatic)\.com\//)
})

async function textFonts(locator: Locator) {
  return locator.evaluate((element) => {
    const families = new Set<string>()
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    while (text.nextNode()) {
      const node = text.currentNode
      if (!node.textContent?.trim() || !node.parentElement) continue
      const family = getComputedStyle(node.parentElement).fontFamily.split(
        ','
      )[0]
      families.add(family.trim().replace(/^["']|["']$/g, ''))
    }
    return [...families]
  })
}

test('applies Playfair Display to the heading and Roboto to the subtitle', async () => {
  await buildNextApp()
  const app = await startNextServer()
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    browser = await chromium.launch()
    const page = await browser.newPage()
    const externalFonts: string[] = []
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (
        ['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname) ||
        (route.request().resourceType() === 'font' &&
          url.origin !== new URL(app.url).origin)
      ) {
        externalFonts.push(url.href)
        return route.abort()
      }
      return route.continue()
    })
    await page.goto(app.url)
    const header = page.locator('header')
    expect(
      await textFonts(header.getByRole('heading').first()),
      'heading font'
    ).toEqual(['Playfair Display'])
    expect(
      await textFonts(header.locator('p').first()),
      'subtitle font'
    ).toEqual(['Roboto'])
    for (const family of ['Playfair Display', 'Roboto']) {
      // Unlike fonts.check(), load() returns no faces for an undeclared family.
      const faces = await page.evaluate(
        async (name) => (await document.fonts.load(`16px "${name}"`)).length,
        family
      )
      expect(faces, `loaded ${family} font face`).toBeGreaterThan(0)
    }
    expect(externalFonts, 'external font requests').toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await app.stop()
    }
  }
}, 240_000)
