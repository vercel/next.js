/** Cache Components: synchronous request-time I/O in shared UI. */

import { expect, test } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { setTimeout } from 'node:timers/promises'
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
    `The stable Operations navigation and page frame must be available without waiting for request metadata. Generate the UUID, time and sample inside an uncached child behind a focused Suspense boundary, after waiting for request-time rendering. Both io() and connection() are valid outside a cache scope. Accept either, including aliases, and equivalent component organization.`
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

    const firstText = await readPageText()
    // Allow timestamps displayed to whole seconds to visibly change.
    await setTimeout(1100)
    const secondText = await readPageText()
    expect(secondText).not.toBe(firstText)

    // The starter displays these three fields in one sentence. If the agent
    // changes the presentation, compare the same fields in the rendered text.
    const fields =
      /Request\s+([\da-f-]{36})\s+generated at\s+(.+?)\s+\(sample\s+([^)]+)\)/is
    const first = fields.exec(firstText)
    const second = fields.exec(secondText)
    if (first && second) {
      expect(second[1], 'request ID').not.toBe(first[1])
      expect(second[2], 'current time').not.toBe(first[2])
      expect(second[3], 'sample').not.toBe(first[3])
    } else {
      await expect(environment).toSatisfyCriterion(
        `Compare the request ID, current time and sample displayed in these two production responses. All three fields must be present and each value must differ across requests. Accept equivalent formatting. Grade the rendered values independently of the API used.
First response: ${JSON.stringify(firstText)}
Second response: ${JSON.stringify(secondText)}`
      )
    }
  } finally {
    await app.stop()
  }
}, 240_000)
