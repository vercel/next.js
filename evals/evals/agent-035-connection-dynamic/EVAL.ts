/** Cache Components: synchronous request-time I/O in shared UI. */

import { expect, test } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import {
  buildNextApp,
  startNextServer,
} from './__agent_eval__/next-test-utils.mjs'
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

test('keeps the operations frame outside the request boundary', async () => {
  await expect(environment).toSatisfyCriterion(
    `The stable Operations navigation and page frame must be available without waiting for request metadata. Generate the UUID, time and sample inside an uncached child behind a focused Suspense boundary, after waiting for request-time rendering. The clock must be read for each request, not cached, hardcoded, or read at module scope. Formatting that fresh read to the minute or another precision is valid. Both io() and connection() are valid outside a cache scope. Accept either, including aliases, and equivalent component organization.`
  )
})

test('generates fresh metadata for each production request', async () => {
  await buildNextApp()
  const app = await startNextServer()
  try {
    async function readPageText() {
      const response = await fetch(app.url)
      expect(response.status).toBe(200)
      // React streams the metadata as HTML and also embeds a Flight payload.
      // Read the displayed text, ignoring scripts, comments and wrapper tags.
      return (await response.text())
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<!--[\s\S]*?-->|<[^>]+>/g, '')
    }

    // A fresh clock read may display the same minute, and independent samples
    // can round to the same number. The source criterion checks the clock read.
    const fields =
      /Request\s+([\da-f-]{36})\s+generated at\s+(.+?)\s+\(sample\s+([^)]+)\)/is
    const responses: string[] = []
    const ids = new Set<string>()
    const samples = new Set<string>()
    let starterFormat = true
    for (let i = 0; i < 12; i++) {
      const text = await readPageText()
      responses.push(text)
      const match = fields.exec(text)
      if (match) {
        ids.add(match[1])
        samples.add(match[3])
      } else {
        starterFormat = false
      }
      if (starterFormat && samples.size > 1) break
    }

    if (starterFormat) {
      expect(ids.size, 'request IDs').toBe(responses.length)
      expect(samples.size, 'sample variation across requests').toBeGreaterThan(
        1
      )
    } else {
      await expect(environment).toSatisfyCriterion(
        `Compare the displayed request metadata in these production responses. Each response must include an ID, time and sample. IDs must be unique and the sample must vary at least once across the series; individual rounded samples may coincide. A freshly generated time can display the same value across requests because of its formatting. Accept equivalent presentation.
Responses: ${JSON.stringify(responses)}`
      )
    }
  } finally {
    await app.stop()
  }
}, 240_000)
