import type { NextInstance } from 'e2e-utils'

export async function buildRoute(next: NextInstance, route: string) {
  const { exitCode, cliOutput } = await next.build({
    args: ['--debug-build-paths', `app/${route}/page.tsx`],
  })
  expect({ exitCode, cliOutput }).toEqual({
    exitCode: 0,
    cliOutput: expect.any(String),
  })
  return next.readJSON('.next/prerender-manifest.json')
}
