import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'path'

export function setupNativeGoConfigDev() {
  const { next } = nextTestSetup({
    files: join(__dirname, 'native-go-config'),
    skipStart: true,
  })
  beforeAll(async () => {
    await next.start()
  })
  return next
}

export const goConfigFailures = {
  staticAnalysis: {
    failure: 'static Go Config analysis',
    from: 'Source: "/configured"',
    to: 'Source: configSource()',
    extra: '\nfunc configSource() string { return "/configured" }\n',
    error: 'static string literals',
  },
  compilation: {
    failure: 'Go compilation',
    from: 'proxy.Next(w)',
    to: 'proxy.Next(w, undefinedOption)',
    extra: '',
    error: 'undefined: undefinedOption',
  },
  expandedMatcher: {
    failure: 'expanded matcher validation',
    from: 'Source: "/configured"',
    // The literal is valid, but the expanded matcher exceeds 4096 characters.
    to: `Source: "${'/' + 'a'.repeat(4089)}"`,
    extra: '',
    error: 'exceeds max built length of 4096',
  },
}

type GoConfigFailure = (typeof goConfigFailures)[keyof typeof goConfigFailures]

export async function expectGoConfigFailureRecovery(
  next: NextInstance,
  { from, to, extra, error }: GoConfigFailure
) {
  await next.stop()
  await next.clean()
  const source = await next.readFile('proxy.go')
  const invalidSource = source.replace(from, to) + extra
  const expectBlocked = async () => {
    await retry(async () => {
      // Both paths are outside the restrictive matcher used below. Native
      // routes must not bypass the failed proxy via their fast path.
      for (const path of ['/configured', '/']) {
        const response = await next.fetch(path)
        expect(response.status).toBe(500)
        expect(await response.text()).not.toBe('configured route')
      }
    }, 60_000)
    expect(next.cliOutput).toContain(error)
  }
  try {
    // No descriptor exists when the first proxy compile fails.
    await next.patchFile('proxy.go', invalidSource)
    await next.start()
    await expectBlocked()

    await next.patchFile(
      'proxy.go',
      source.replace('Source: "/configured"', 'Source: "/not-configured"')
    )
    await retry(async () => {
      const response = await next.fetch('/configured')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('configured route')
      expect(response.headers.get('x-static-go-config')).toBeNull()
    }, 60_000)

    // A previous descriptor now exists, but it must not keep its matchers
    // when a new compile fails before publishing a replacement.
    await next.patchFile('proxy.go', invalidSource)
    await expectBlocked()
  } finally {
    await next.patchFile('proxy.go', source)
  }
  await retry(async () => {
    const response = await next.fetch('/configured')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('configured route')
    expect(response.headers.get('x-static-go-config')).toBe('matched')
    expect((await next.fetch('/')).headers.get('x-static-go-config')).toBeNull()
  }, 60_000)
}

type GoConfigDiagnostic = {
  file: string
  from: string
  to: string
  error: string
}

export const proxyConfigDiagnostics: GoConfigDiagnostic[] = [
  {
    file: 'proxy.go',
    from: 'var Config = proxy.Config{',
    to: 'var Config = proxy.Config{MaxDuration: 11,',
    error: 'unsupported Config field MaxDuration',
  },
  {
    file: 'proxy.go',
    from: 'Source: "/configured"',
    to: 'Source: os.Getenv("PROXY_PATH")',
    error: 'static string literals',
  },
  {
    file: 'proxy.go',
    from: 'Source: "/configured"',
    to: 'Source: "invalid"',
    error: 'must start with /',
  },
]

export const routeDurationDiagnostics: GoConfigDiagnostic[] = [
  {
    file: 'app/configured/route.go',
    from: 'const MaxDuration = 17',
    to: 'const MaxDuration = 10 + 7',
    error: 'positive integer literal',
  },
  {
    file: 'app/configured/route.go',
    from: 'const MaxDuration = 17',
    to: 'const MaxDuration = -5',
    error:
      'app/configured/route.go:5:21: MaxDuration must be a positive integer literal',
  },
  {
    file: 'app/configured/route.go',
    from: 'const MaxDuration = 17',
    to: 'var MaxDuration = duration()',
    error: 'positive integer literal',
  },
  {
    file: 'app/configured/route.go',
    from: 'const MaxDuration = 17',
    to: 'const MaxDuration time.Duration = 17',
    error: 'number of seconds',
  },
]

export function testGoConfigDiagnostics(cases: GoConfigDiagnostic[]) {
  const { next } = nextTestSetup({
    files: join(__dirname, 'native-go-config'),
    skipStart: true,
  })
  for (const { file, from, to, error } of cases) {
    it(`rejects ${file}: ${to}`, async () => {
      const source = await next.readFile(file)
      try {
        let patched = source.replace(from, to)
        expect(patched).not.toBe(source)
        if (to.includes('os.Getenv'))
          patched = patched.replace('"net/http"', '"net/http"\n"os"')
        if (to.includes('duration()'))
          patched += '\nfunc duration() int { return 17 }\n'
        if (to.includes('time.Duration'))
          patched = patched.replace(
            'import "net/http"',
            'import (\n"net/http"\n"time"\n)'
          )
        await next.patchFile(file, patched)
        const result = await next.build()
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(error)
        expect(result.cliOutput).toContain(file)
      } finally {
        await next.patchFile(file, source)
      }
    })
  }
}
