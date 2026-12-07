import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { NextDeployInstance } from '../../../lib/next-modes/next-deploy'

// The native RSC runtime requires Turbopack. On Vercel it deploys only through the
// adapter.
// @force-gate turbopack && (!deploy || adapter)
describe('native-rsc-runtime', () => {
  const { next, isNextDev, isNextStart, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    it('is a build error under `next dev`', async () => {
      await next.fetch('/')
      await retry(async () => {
        expect(next.cliOutput).toContain("`next dev` isn't supported yet.")
      })
    })
  } else {
    if (isNextStart) {
      it('builds the page as dynamic', async () => {
        const manifest = await next.readJSON('.next/prerender-manifest.json')
        expect(Object.keys(manifest.routes)).not.toContain('/')
        expect(await next.hasFile('.next/server/app/index.html')).toBe(false)
      })
    }

    it('serves the page', async () => {
      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(res.headers.get('cache-control')).toBe(
        'private, no-cache, no-store, max-age=0, must-revalidate'
      )
      expect(await res.text()).toBe(
        '<!DOCTYPE html><html><head></head><body><p>hello world</p></body></html>'
      )
    })

    // Under `next start`, router-server sets the config's headers on the
    // response before the page's entry runs, and the bridge has to replace them.
    // On Vercel the platform applies the config's headers outside the function,
    // so there's nothing of the bridge's to check.
    if (!isNextDeploy) {
      it('replaces a header the config sets', async () => {
        const res = await next.fetch('/?config-header=1')
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      })
    }

    it('answers methods other than GET and HEAD with a 405', async () => {
      const res = await next.fetch('/', { method: 'POST' })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('GET, HEAD')
    })

    it('leaves not-found on App Router', async () => {
      const res = await next.fetch('/missing')
      expect(res.status).toBe(404)
    })
  }
})

// @force-gate turbopack && !dev && (!deploy || adapter)
describe('native-rsc-runtime with a page that throws', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      // Each render throws an error of its own, with a unique id.
      'app/page.tsx': [
        'export default function Page(): never {',
        "  throw new Error('page failed (' + crypto.randomUUID() + ')')",
        '}',
      ].join('\n'),
    },
  })

  it('renders a 500 and reports the error once', async () => {
    const getOutput = next.getCliOutputFromHere()
    const since = new Date()
    const deadline = Date.now() + 60_000
    for (let i = 0; i < 2; i++) {
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('')
    }
    const readOutput = () =>
      isNextDeploy
        ? (next as NextDeployInstance).getRuntimeLogs({ since, deadline })
        : Promise.resolve(getOutput())
    const reports = (output: string) =>
      output.match(/page failed \([0-9a-f-]{36}\)/g) ?? []
    // Wait for both renders' errors, which on Vercel can arrive late and in
    // pieces, then read the logs once more: each error is reported once.
    await retry(
      async () => {
        expect(new Set(reports(await readOutput())).size).toBe(2)
      },
      isNextDeploy ? 60_000 : 3000
    )
    const reported = reports(await readOutput())
    expect(reported).toHaveLength(new Set(reported).size)
  })
})

// These cases run failing builds, which can't be deployed.
// @force-gate turbopack && !dev && !deploy
describe('native-rsc-runtime build errors', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  // Builds with `files` patched in, then restores the fixture.
  async function build(
    files: Record<string, string | ((content: string | undefined) => string)>
  ) {
    const originals = new Map<string, string | undefined>()
    for (const [name, content] of Object.entries(files)) {
      originals.set(
        name,
        (await next.hasFile(name)) ? await next.readFile(name) : undefined
      )
      await next.patchFile(name, content)
    }
    try {
      return await next.runCommand(['build'])
    } finally {
      for (const [name, original] of originals) {
        if (original !== undefined) {
          await next.patchFile(name, original)
        } else {
          await next.deleteFile(name)
        }
      }
    }
  }

  // Builds with `files` patched in and expects the build to fail with each of
  // `messages`. Returns the build's output.
  async function expectBuildErrors(
    files: Record<string, string | ((content: string | undefined) => string)>,
    messages: string[]
  ): Promise<string> {
    const { exitCode, cliOutput } = await build(files)
    expect(exitCode).not.toBe(0)
    for (const message of messages) {
      expect(cliOutput).toContain(message)
    }
    return cliOutput
  }

  it('requires experimental.nativeRscRuntime', async () => {
    await expectBuildErrors(
      {
        'next.config.ts': (config) =>
          config!.replace('nativeRscRuntime: true,', ''),
      },
      ['It requires `experimental.nativeRscRuntime`.']
    )
  })

  it("can't be used by route handlers or metadata routes", async () => {
    await expectBuildErrors(
      {
        'app/api/route.ts': [
          'export const experimental_nativeRscRuntime = true',
          '',
          'export function GET() {',
          "  return new Response('hello world')",
          '}',
        ].join('\n'),
        'app/sitemap.ts': [
          'export const experimental_nativeRscRuntime = true',
          '',
          'export default function sitemap() {',
          '  return []',
          '}',
        ].join('\n'),
      },
      [
        '"/api" can\'t use the native RSC runtime',
        'app/api/route.ts',
        '"/sitemap.xml" can\'t use the native RSC runtime',
        'app/sitemap.ts',
        '`experimental_nativeRscRuntime` is only for pages. Remove the export.',
      ]
    )
  })

  // File structure, segment exports, and client references the runtime doesn't support
  // yet are build errors, never a fallback to App Router. One build reports all of
  // them, each at its own file. A root layout other than `app/layout` can't
  // share this fixture's root layout, so it isn't covered here.
  it("reports every feature a route uses that isn't supported yet", async () => {
    const empty = 'export default function Empty() { return null }'
    await expectBuildErrors(
      {
        'app/page.tsx': [
          "import Link from 'next/link'",
          '',
          "export const ensureStatic = 'shell'",
          'export const instant = true',
          "export const metadata = { title: 'hello' }",
          '',
          'export default function Page() {',
          '  return <Link href="/">hello world</Link>',
          '}',
        ].join('\n'),
        'app/loading.tsx': empty,
        'app/template.tsx': [
          "import type { ReactNode } from 'react'",
          '',
          'export default function Template({ children }: { children: ReactNode }) {',
          '  return children',
          '}',
        ].join('\n'),
        'app/error.tsx': `'use client'\n\n${empty}`,
        // Built-in pages don't inherit the export, but their own file setting it
        // is still an error.
        'app/not-found.tsx': [
          'export const experimental_nativeRscRuntime = true',
          '',
          empty,
        ].join('\n'),
        'app/icon.svg':
          '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        'app/client/page.tsx': `'use client'\n\n${empty}`,
        // Segments between the root layout and the page, and an export the build
        // can't read statically.
        'app/nested/layout.tsx': [
          "import type { ReactNode } from 'react'",
          '',
          'export let experimental_nativeRscRuntime = true',
          '',
          'export default function Layout({ children }: { children: ReactNode }) {',
          '  return children',
          '}',
        ].join('\n'),
        'app/nested/page.tsx': empty,
        // A parallel route slot, with a page only in the slot.
        'app/default.tsx': empty,
        'app/@slot/default.tsx': empty,
        'app/@slot/inslot/page.tsx': empty,
      },
      [
        "Client components aren't supported yet.",
        "`metadata`, `viewport`, and their `generate…` functions aren't supported yet.",
        "`ensureStatic` isn't supported yet.",
        "`instant` isn't supported yet.",
        'app/page.tsx',
        "`loading` files aren't supported yet.",
        'app/loading.tsx',
        "`template` files aren't supported yet.",
        'app/template.tsx',
        "`error` files aren't supported yet.",
        'app/error.tsx',
        '"/_not-found" can\'t use the native RSC runtime',
        "`not-found` files aren't supported yet.",
        'app/not-found.tsx',
        "Metadata files (`icon`) aren't supported yet.",
        'app/icon.svg',
        'app/client/page.tsx',
        'Only a page directly inside the root layout is supported so far',
        'app/nested/page.tsx',
        'It needs to be `export const experimental_nativeRscRuntime = true`.',
        'app/nested/layout.tsx',
        "Parallel routes aren't supported yet.",
        'app/@slot/inslot/page.tsx',
      ]
    )
  })

  describe('Go imports', () => {
    const onlyOnRuntime =
      'Go can only be imported by pages on the native RSC runtime'
    const notImplemented = "Go imports aren't implemented yet"

    // Any `.go` file of a package imports the whole package. The fixture declares
    // the module type itself.
    const goPackage = {
      'go.d.ts': "declare module '*.go'\n",
      'greet/greet.go': [
        'package greet',
        '',
        'func Greet(name string) string {',
        '  return "Hello, " + name + "!"',
        '}',
      ].join('\n'),
    }
    // The root layout no longer opts in, so each page chooses its runtime.
    const layoutOnAppRouter = {
      'app/layout.tsx': (layout: string | undefined) =>
        layout!.replace(
          'export const experimental_nativeRscRuntime = true',
          ''
        ),
    }
    const pageImporting = (from: string, onRuntime: boolean) =>
      [
        `import { Greet } from '${from}'`,
        '',
        ...(onRuntime
          ? ['export const experimental_nativeRscRuntime = true', '']
          : []),
        'export default function Page() {',
        "  return <p>{Greet('Andrew')}</p>",
        '}',
      ].join('\n')

    it("aren't implemented yet on the runtime", async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [notImplemented, 'app/page.tsx']
      )
      expect(output).not.toContain(onlyOnRuntime)
    })

    it('are a build error everywhere else', async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'app/other/page.tsx': [
            "import { Greet } from '../../greet/greet.go'",
            "import { Client } from './client'",
            '',
            'export default function Page() {',
            "  return <Client name={Greet('Andrew')} />",
            '}',
          ].join('\n'),
          'app/other/client.tsx': [
            "'use client'",
            '',
            "import { Greet } from '../../greet/greet.go'",
            '',
            'export function Client({ name }: { name: string }) {',
            '  return <p>{Greet(name)}</p>',
            '}',
          ].join('\n'),
          'app/api/route.ts': [
            "import { Greet } from '../../greet/greet.go'",
            '',
            'export function GET() {',
            "  return new Response(Greet('Andrew'))",
            '}',
          ].join('\n'),
        },
        [
          onlyOnRuntime,
          'app/other/page.tsx',
          'app/other/client.tsx',
          'app/api/route.ts',
        ]
      )
      expect(output).not.toContain(notImplemented)
    })

    it('leave `.go` files alone with experimental.nativeRscRuntime off', async () => {
      const { exitCode, cliOutput } = await build({
        ...goPackage,
        ...layoutOnAppRouter,
        'next.config.ts': (config) =>
          config!.replace('nativeRscRuntime: true,', ''),
        'app/page.tsx': [
          "const source = new URL('../greet/greet.go', import.meta.url)",
          '',
          'export default function Page() {',
          '  return <p>{source.pathname}</p>',
          '}',
        ].join('\n'),
      })
      expect(cliOutput).not.toContain(onlyOnRuntime)
      expect(exitCode).toBe(0)
    })

    // A module that both kinds of page import compiles once per layer, so only
    // the App Router side can't import Go.
    it('are checked per layer in code both runtimes share', async () => {
      await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'lib/shared.ts': "export { Greet } from '../greet/greet.go'",
          'app/page.tsx': pageImporting('../lib/shared', true),
          'app/other/page.tsx': pageImporting('../../lib/shared', false),
        },
        [onlyOnRuntime, notImplemented, 'lib/shared.ts']
      )
    })
  })
})
