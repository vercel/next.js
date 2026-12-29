/** Cache Components: URL data and shell boundaries. */

import { expect, test } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { environment } from '@vercel/agent-eval/eval'

const IGNORE_DIRS = new Set(['.git', '.next', 'node_modules', 'dist', 'build'])

function readSource(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    if (IGNORE_DIRS.has(entry)) return []
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return readSource(path)
    if (entry === 'EVAL.ts' || !/\.(ts|tsx|js|jsx)$/.test(entry)) return []
    return readFileSync(path, 'utf8')
  })
}

const source = readSource(process.cwd()).join('\n')
const config = readFileSync(join(process.cwd(), 'next.config.ts'), 'utf8')

test('enables Cache Components without opt-outs', () => {
  expect(config).toMatch(/cacheComponents\s*:\s*true/)
  expect(source).not.toMatch(/export\s+(?:const|var|let)\s+instant\s*=\s*false/)
})

test('keeps a useful shop frame in the static shell', async () => {
  await expect(environment).toSatisfyCriterion(
    `Judge what a visitor sees on /products/[slug] while both params and searchParams are pending. Include parent layouts. The starter's "Signal Shop" home link and "Signal Shop collection" label together are enough. Accept equivalent shop framing without requiring extra links, a heading, or specific markup. The product name, price, and related products can all arrive later.

Reject a shell that shows only global navigation and a loading state, or hides the collection context until either URL value resolves.`
  )
})

test('resolves URL data below meaningful boundaries', async () => {
  await expect(environment).toSatisfyCriterion(
    `The route must read the slug from params and the currency from searchParams below one or more Suspense boundaries that leave the shop frame visible. A single focused fallback such as "Loading product details..." is meaningful for both URL promises. Accept equivalent loading UI and component organization, including a layout that provides the frame with loading.tsx around an async page.

Reject solutions that block the frame on either URL promise or use a null or empty fallback for the product details.`
  )
})

test('keys reusable product details by every input', async () => {
  await expect(environment).toSatisfyCriterion(
    `Product lookup must be cached in a focused reusable data function. Every value that can change its output, including the product slug and currency, must be passed into the cached function so it participates in the cache key. Reject broad page caching or a cache that can return one product or currency for another. Accept equivalent component and file organization.`
  )
})

test('streams related products independently', async () => {
  await expect(environment).toSatisfyCriterion(
    `Related products must remain behind their own meaningful Suspense boundary so they can stream independently after the primary product details. Reject solutions that block the primary details on related products or combine the whole page under one fallback. Accept equivalent component and file organization.`
  )
})
