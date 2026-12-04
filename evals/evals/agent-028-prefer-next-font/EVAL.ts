import { chromium, type Locator } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  buildNextApp,
  startNextServer,
} from './__agent_eval__/next-test-utils.mjs'

test('configures Next.js fonts inside BlogHeader', () => {
  const source = readFileSync(join(process.cwd(), 'app/BlogHeader.tsx'), 'utf8')
  expect(source).toMatch(/from\s+['"]next\/font\/google['"]/)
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
  } finally {
    try {
      await browser?.close()
    } finally {
      await app.stop()
    }
  }
}, 240_000)
