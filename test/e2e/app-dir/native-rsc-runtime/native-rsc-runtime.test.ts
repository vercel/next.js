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
    const notImplemented = "Calling Go functions isn't implemented yet"
    const unableToCompile = 'Unable to compile the Go package'

    // Any `.go` file of a package imports the whole package. The package is in a
    // module, so the runtime side can compile it.
    const goPackage = {
      'go.mod': 'module example.com/native-rsc-runtime\n\ngo 1.24\n',
      'greet/greet.go': [
        'package greet',
        '',
        'func Greet(name string) string {',
        '  return "Hello, " + name + "!"',
        '}',
      ].join('\n'),
      'greet/shout.go': [
        'package greet',
        '',
        'import "strings"',
        '',
        'type Message struct {',
        '  Text string   `json:"text"`',
        '  Tags []string `json:"tags"`',
        '}',
        '',
        'func Shout(m Message) (*Message, error) {',
        '  return &Message{Text: strings.ToUpper(m.Text), Tags: m.Tags}, nil',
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

    // The build compiles the package, sync and async functions alike, but the
    // server can't call it yet. Files that `go build` would exclude by their build
    // constraints aren't scanned or compiled. A function whose first parameter is
    // a context.Context, imported under any name, is async.
    it("compiles a package that can be imported, but calling it isn't implemented yet", async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'greet/fetch.go': [
            'package greet',
            '',
            'import "context"',
            '',
            'func Fetch(ctx context.Context, id string) (string, error) {',
            '  return id, nil',
            '}',
          ].join('\n'),
          'greet/ping.go': [
            'package greet',
            '',
            'import gocontext "context"',
            '',
            'func Ping(_ gocontext.Context) {}',
          ].join('\n'),
          'greet/greet_windows.go': [
            'package greet',
            '',
            'func Watch(ch chan string) {}',
          ].join('\n'),
          'greet/generate.go': [
            '//go:build ignore',
            '',
            'package main',
            '',
            'func main() {}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          // The file of the first function, by name.
          'greet/fetch.go',
          notImplemented,
          'The Go package `greet` compiles and exports `Fetch`, `Greet`, `Ping`, `Shout`.',
        ]
      )
      expect(output).not.toContain('`Watch`')
      expect(output).not.toContain("can't be imported")
      expect(output).not.toContain(unableToCompile)
    })

    // The generated `main` package imports the package by its import path.
    it('need a go.mod', async () => {
      const { 'go.mod': _, ...withoutModule } = goPackage
      const output = await expectBuildErrors(
        {
          ...withoutModule,
          ...layoutOnAppRouter,
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          `${unableToCompile} \`greet\``,
          "Go imports need a go.mod file in the package's directory or one of its parents within the project, but greet has none.",
        ]
      )
      expect(output).not.toContain(notImplemented)
    })

    // The scan leaves type checking to the compiler.
    it("report Go's errors for a package that doesn't compile", async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'greet/typo.go': [
            'package greet',
            '',
            'func Typo(x Fooo) string {',
            '  return ""',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [`${unableToCompile} \`greet\``, 'undefined: Fooo']
      )
      expect(output).not.toContain(notImplemented)
    })

    // C sources aren't tracked as inputs of the build.
    it('reject cgo', async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'greet/native.go': [
            'package greet',
            '',
            '// int answer(void) { return 42; }',
            'import "C"',
            '',
            'func Answer() int {',
            '  return int(C.answer())',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          `${unableToCompile} \`greet\``,
          "cgo isn't supported in imported Go packages yet: example.com/native-rsc-runtime/greet",
        ]
      )
      expect(output).not.toContain(notImplemented)
    })

    // Every exported function is importable, so one the JSON calling
    // convention can't support is an error at its Go file, not a skip.
    it("rejects exported functions that JSON calls can't support", async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'greet/watch.go': [
            'package greet',
            '',
            'func Watch(ch chan string) {}',
            '',
            'func Each(names ...string) map[int]string {',
            '  return nil',
            '}',
            '',
            'func Upload(data []byte) {}',
          ].join('\n'),
          // A misspelled type isn't the scan's to report: only a type written
          // with another package's name is.
          'greet/more.go': [
            'package greet',
            '',
            'import "time"',
            '',
            'func Pair[T any](a, b T) []T {',
            '  return nil',
            '}',
            '',
            'func Split(s string) (string, string, error) {',
            '  return s, s, nil',
            '}',
            '',
            'func Parse(s string) (error, string) {',
            '  return nil, s',
            '}',
            '',
            'func Since(t time.Time) string {',
            '  return t.String()',
            '}',
            '',
            'func Typo(x Fooo) string {',
            '  return ""',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          'greet/watch.go:3:12',
          "The Go function `Watch` can't be imported",
          "Parameter ch has type chan string: channels aren't supported.",
          'greet/watch.go:5:11',
          "The Go function `Each` can't be imported",
          "Parameter names: variadic parameters aren't supported.",
          'greet/watch.go:5:28',
          'Its result has type map[int]string: map keys must be strings.',
          'greet/watch.go:9:13',
          "The Go function `Upload` can't be imported",
          "Parameter data has type []byte: byte slices aren't supported, since JSON carries them as base64 strings.",
          'greet/more.go:5:6',
          "Generic functions aren't supported.",
          'greet/more.go:9:39',
          'It returns 3 results; it can return (), (T), (error) or (T, error).',
          'greet/more.go:13:23',
          'Only its last result can be an error.',
          'greet/more.go:17:12',
          "Parameter t has type time.Time: types from other packages aren't supported yet.",
        ]
      )
      expect(output).not.toContain('`Greet` can')
      expect(output).not.toContain('`Typo` can')
    })

    // Calls don't pass the context, so it can only come first.
    it("rejects a context.Context that isn't the first parameter", async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'greet/later.go': [
            'package greet',
            '',
            'import "context"',
            '',
            'func Later(name string, ctx context.Context) string {',
            '  return name',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          'greet/later.go:5:25',
          "The Go function `Later` can't be imported",
          'Parameter ctx has type context.Context: only the first parameter can be a context.Context.',
        ]
      )
      expect(output).not.toContain('`Greet` can')
    })

    it('rejects a package without exported functions', async () => {
      const output = await expectBuildErrors(
        {
          ...layoutOnAppRouter,
          'greet/greet.go': [
            'package greet',
            '',
            'func greet(name string) string {',
            '  return "Hello, " + name + "!"',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          'greet/greet.go:1:9',
          "The Go package `greet` can't be imported",
          'Package greet has no exported functions',
        ]
      )
      expect(output).not.toContain(unableToCompile)
    })

    it("rejects packages that can't be scanned", async () => {
      const output = await expectBuildErrors(
        {
          ...layoutOnAppRouter,
          'cmd/cmd.go': ['package main', '', 'func Run() {}'].join('\n'),
          'mixed/one.go': ['package one', '', 'func One() {}'].join('\n'),
          'mixed/two.go': ['package two', '', 'func Two() {}'].join('\n'),
          'broken/broken.go': [
            'package broken',
            '',
            'func Broken( {',
            '}',
          ].join('\n'),
          'dotted/dotted.go': [
            'package dotted',
            '',
            'import . "net/http"',
            '',
            'func Fetch(c Client) {}',
          ].join('\n'),
          'app/page.tsx': [
            "import * as cmd from '../cmd/cmd.go'",
            "import * as mixed from '../mixed/one.go'",
            "import * as broken from '../broken/broken.go'",
            "import * as dotted from '../dotted/dotted.go'",
            '',
            'export const experimental_nativeRscRuntime = true',
            '',
            'export default function Page() {',
            '  return <p>{[cmd, mixed, broken, dotted].length}</p>',
            '}',
          ].join('\n'),
        },
        [
          'cmd/cmd.go:1:9',
          "The Go package `main` can't be imported",
          "An imported package can't be package main",
          'mixed/two.go:1:9',
          "The Go package `one` can't be imported",
          'Found packages one and two in one directory',
          'broken/broken.go:3:14',
          "The Go package in broken can't be imported",
          "Expected ')', found '{'",
          'dotted/dotted.go:3:8',
          "The Go package `dotted` can't be imported",
          "Dot imports aren't supported: the scanner can't tell which package a dot-imported type comes from",
        ]
      )
      expect(output).not.toContain(unableToCompile)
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
      expect(output).not.toContain(unableToCompile)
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
      const output = await expectBuildErrors(
        {
          ...goPackage,
          ...layoutOnAppRouter,
          'lib/shared.ts': "export { Greet } from '../greet/greet.go'",
          'app/page.tsx': pageImporting('../lib/shared', true),
          'app/other/page.tsx': pageImporting('../../lib/shared', false),
        },
        [onlyOnRuntime, 'lib/shared.ts']
      )
      expect(output).not.toContain(unableToCompile)
    })

    // Each package's library has its own Go runtime, and one process can't load
    // two, so when the app imports more than one package, every one of them is an
    // error: none wins by path order.
    it('allow only one Go package per app', async () => {
      const output = await expectBuildErrors(
        {
          ...goPackage,
          'salute/salute.go': [
            'package salute',
            '',
            'func Salute(name string) string {',
            '  return "Hi, " + name',
            '}',
          ].join('\n'),
          'app/page.tsx': pageImporting('../greet/greet.go', false),
          'app/other/page.tsx': [
            "import { Salute } from '../../salute/salute.go'",
            '',
            'export default function Page() {',
            "  return <p>{Salute('Andrew')}</p>",
            '}',
          ].join('\n'),
        },
        [
          'greet/greet.go',
          'salute/salute.go',
          'The app imports the Go packages `greet` in greet and `salute` in salute.',
        ]
      )
      expect(
        output.split('Only one Go package per app is supported so far').length -
          1
      ).toBe(2)
      expect(output).not.toContain(unableToCompile)
    })

    // The library builds in a generated workspace, which would replace the
    // project's.
    it('reject a go.work', async () => {
      await expectBuildErrors(
        {
          ...goPackage,
          'go.work': 'go 1.24\n\nuse .\n',
          'app/page.tsx': pageImporting('../greet/greet.go', true),
        },
        [
          'Unable to compile the Go package `greet`',
          'Go workspaces are not supported in this release',
        ]
      )
    })
  })
})
