import { join } from 'path'
import type { NextInstance } from 'e2e-utils'
import { retry, runNextCommand } from 'next-test-utils'

// The fixture lives in its own directory so this test file is not copied into
// the app, where `tsc` would type-check it.
export const FIXTURE_DIR = join(__dirname, 'fixture')
export const DEV_VALIDATOR = '.next/dev/types/validator.ts'

export async function waitForDevValidator(
  next: NextInstance,
  route: string,
  expected: string,
  validator = DEV_VALIDATOR
) {
  // Compile the route so bundler-specific dev types are generated too.
  expect((await next.fetch(route)).status).toBe(200)
  await retry(
    async () => {
      const content = await next.readFile(validator).catch(() => '')
      expect(content).toContain(expected)
    },
    5000,
    500
  )
}

export async function runTypegen(next: NextInstance) {
  const { code, stdout, stderr } = await runNextCommand(
    ['typegen', next.testDir],
    { stdout: true, stderr: true }
  )
  expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 })
}
