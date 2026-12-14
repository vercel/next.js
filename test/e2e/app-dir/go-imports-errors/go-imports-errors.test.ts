import { nextTestSetup } from 'e2e-utils'

// @force-gate turbopack && !dev && !deploy
describe('go-imports build errors', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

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

  const onlyOnServer =
    'Go can only be imported by Server Components, Server Actions, and route handlers'
  const asyncOnly = 'App Router can only call async Go functions'
  const unableToCompile = 'Unable to compile the Go package'

  const asyncGoPackage = {
    'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
    'greet/greet.go': [
      'package greet',
      '',
      'import "context"',
      '',
      'func Greet(_ context.Context, name string) string {',
      '  return "Hello, " + name + "!"',
      '}',
    ].join('\n'),
  }

  const syncGoPackage = {
    'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
    'greet/greet.go': [
      'package greet',
      '',
      'func Greet(name string) string {',
      '  return "Hello, " + name + "!"',
      '}',
      '',
      'func Shout(name string) string {',
      '  return name + "!"',
      '}',
    ].join('\n'),
  }

  it('rejects Go imports outside App Router Node.js server code', async () => {
    const output = await expectBuildErrors(
      {
        ...asyncGoPackage,
        'app/other/page.tsx': [
          "import { Client } from './client'",
          '',
          'export default function Page() {',
          '  return <Client name="Andrew" />',
          '}',
        ].join('\n'),
        'app/other/client.tsx': [
          "'use client'",
          '',
          "import { Greet } from '../../greet/greet.go'",
          '',
          'export function Client({ name }: { name: string }) {',
          '  return <p>{String(Greet(name))}</p>',
          '}',
        ].join('\n'),
        'proxy.ts': [
          "import { Greet } from './greet/greet.go'",
          '',
          'export function proxy() {',
          '  void Greet("Andrew")',
          '}',
        ].join('\n'),
        'pages/legacy.tsx': [
          "import { Greet } from '../greet/greet.go'",
          '',
          'export default function Legacy() {',
          '  return <p>{String(Greet("Andrew"))}</p>',
          '}',
        ].join('\n'),
      },
      [onlyOnServer, 'app/other/client.tsx', 'proxy.ts', 'pages/legacy.tsx']
    )
    expect(output).not.toContain(unableToCompile)
  })

  it('rejects Go imports in Edge runtime route handlers', async () => {
    const output = await expectBuildErrors(
      {
        ...asyncGoPackage,
        'app/api/edge/route.ts': [
          "import { Greet } from '../../../greet/greet.go'",
          '',
          "export const runtime = 'edge'",
          '',
          'export async function GET() {',
          "  return new Response(await Greet('Andrew'))",
          '}',
        ].join('\n'),
      },
      [onlyOnServer, 'app/api/edge/route.ts']
    )
    expect(output).not.toContain(unableToCompile)
  })

  it('rejects Go packages with sync functions in App Router', async () => {
    const output = await expectBuildErrors(
      {
        ...syncGoPackage,
        'app/page.tsx': [
          "import { Greet } from '../greet/greet.go'",
          '',
          'export default async function Page() {',
          "  return <p>{await Greet('Andrew')}</p>",
          '}',
        ].join('\n'),
      },
      [
        asyncOnly,
        'The Go package `greet` has sync functions: `Greet` and `Shout`. Give each exported function a context.Context as its first parameter',
        'greet/greet.go:3:6',
      ]
    )
    expect(output).not.toContain(onlyOnServer)
    expect(output).not.toContain(unableToCompile)
  })

  it('reports unsupported Go function signatures during scanning', async () => {
    await expectBuildErrors(
      {
        'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
        'bad/bad.go': [
          'package bad',
          '',
          'import (',
          '  "context"',
          '  "time"',
          ')',
          '',
          'func WithChan(_ context.Context, ch chan int) {}',
          'func WithBytes(_ context.Context, b []byte) {}',
          'func WithTime(_ context.Context, t time.Time) {}',
          'func Generic[T any](_ context.Context, x T) T { return x }',
        ].join('\n'),
        'app/page.tsx': [
          "import { WithChan } from '../bad/bad.go'",
          '',
          'export default async function Page() {',
          '  return <p>{String(WithChan)}</p>',
          '}',
        ].join('\n'),
      },
      [
        "The Go function `WithChan` can't be imported",
        "The Go function `WithBytes` can't be imported",
        "The Go function `WithTime` can't be imported",
        "The Go function `Generic` can't be imported",
      ]
    )
  })

  it('reports a package whose files are all excluded by build constraints', async () => {
    await expectBuildErrors(
      {
        'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
        'ignored/gen.go': [
          '//go:build ignore',
          '',
          'package main',
          '',
          'func main() {}',
        ].join('\n'),
        'app/page.tsx': [
          "import { Nothing } from '../ignored/gen.go'",
          '',
          'export default async function Page() {',
          '  return <p>{String(Nothing)}</p>',
          '}',
        ].join('\n'),
      },
      [
        "The Go package in ignored can't be imported",
        'No Go source files match the target platform',
      ]
    )
  })

  it('requires a go.mod file', async () => {
    const { 'go.mod': _, ...withoutModule } = asyncGoPackage
    await expectBuildErrors(
      {
        ...withoutModule,
        'app/page.tsx': [
          "import { Greet } from '../greet/greet.go'",
          '',
          'export default async function Page() {',
          "  return <p>{await Greet('Andrew')}</p>",
          '}',
        ].join('\n'),
      },
      [
        `${unableToCompile} \`greet\``,
        "Go imports need a go.mod file in the package's directory or one of its parents within the project, but greet has none.",
      ]
    )
  })

  it('reports Go compiler errors for a package that does not compile', async () => {
    await expectBuildErrors(
      {
        ...asyncGoPackage,
        'greet/typo.go': [
          'package greet',
          '',
          'import "context"',
          '',
          'func Typo(_ context.Context, x Fooo) string {',
          '  return ""',
          '}',
        ].join('\n'),
        'app/page.tsx': [
          "import { Greet } from '../greet/greet.go'",
          '',
          'export default async function Page() {',
          "  return <p>{await Greet('Andrew')}</p>",
          '}',
        ].join('\n'),
      },
      ['undefined: Fooo']
    )
  })

  it('rejects importing more than one Go package in one app', async () => {
    await expectBuildErrors(
      {
        ...asyncGoPackage,
        'other/other.go': [
          'package other',
          '',
          'import "context"',
          '',
          'func Ping(_ context.Context) string { return "pong" }',
        ].join('\n'),
        'app/page.tsx': [
          "import { Greet } from '../greet/greet.go'",
          '',
          'export default async function Page() {',
          "  return <p>{await Greet('Andrew')}</p>",
          '}',
        ].join('\n'),
        'app/api/ping/route.ts': [
          "import { Ping } from '../../../other/other.go'",
          '',
          'export async function GET() {',
          '  return new Response(await Ping())',
          '}',
        ].join('\n'),
      },
      [
        'Only one Go package per app is supported so far',
        '`greet` in greet and `other` in other',
      ]
    )
  })

  it('rejects Go packages under internal/ with a clear error', async () => {
    await expectBuildErrors(
      {
        'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
        'internal/secret/secret.go': [
          'package secret',
          '',
          'import "context"',
          '',
          'func Secret(_ context.Context) string { return "shh" }',
        ].join('\n'),
        'app/page.tsx': [
          "import { Secret } from '../internal/secret/secret.go'",
          '',
          'export default async function Page() {',
          '  return <p>{await Secret()}</p>',
          '}',
        ].join('\n'),
      },
      [
        `${unableToCompile} \`secret\``,
        "Go packages under `internal/` (internal/secret) can't be imported",
      ]
    )
  })

  it('rejects Go packages in directories that are not valid Go import paths', async () => {
    await expectBuildErrors(
      {
        'go.mod': 'module example.com/go-imports-errors\n\ngo 1.24\n',
        'app/(group)/helper/helper.go': [
          'package helper',
          '',
          'import "context"',
          '',
          'func Help(_ context.Context) string { return "ok" }',
        ].join('\n'),
        'app/page.tsx': [
          "import { Help } from './(group)/helper/helper.go'",
          '',
          'export default async function Page() {',
          '  return <p>{await Help()}</p>',
          '}',
        ].join('\n'),
      },
      [
        `${unableToCompile} \`helper\``,
        "The directory `app/(group)/helper` isn't a valid Go import path (invalid segment `(group)`)",
      ]
    )
  })

  it('builds a Go package at a nested module root', async () => {
    const { exitCode, cliOutput } = await build({
      'greet/go.mod': 'module example.com/nested-greet\n\ngo 1.24\n',
      'greet/greet.go': asyncGoPackage['greet/greet.go'],
      'app/page.tsx': [
        "import { Suspense } from 'react'",
        "import { Greet } from '../greet/greet.go'",
        '',
        'async function Greeting() {',
        "  return <p>{await Greet('Andrew')}</p>",
        '}',
        '',
        'export default function Page() {',
        '  return (',
        '    <Suspense fallback={<p>Loading</p>}>',
        '      <Greeting />',
        '    </Suspense>',
        '  )',
        '}',
      ].join('\n'),
    })
    expect(exitCode).toBe(0)
    expect(cliOutput).not.toContain(unableToCompile)
  })

  it('leaves .go files untouched when experimental.goImports is off', async () => {
    const { exitCode, cliOutput } = await build({
      ...asyncGoPackage,
      'next.config.ts': 'export default {}',
      'app/page.tsx': [
        "const goUrl = new URL('../greet/greet.go', import.meta.url).href",
        '',
        'export default function Page() {',
        '  return <p>{goUrl}</p>',
        '}',
      ].join('\n'),
    })
    expect(exitCode).toBe(0)
    expect(cliOutput).not.toContain(onlyOnServer)
    expect(cliOutput).not.toContain(unableToCompile)
  })
})
