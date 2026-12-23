import { nextTestSetup } from 'e2e-utils'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import type { RequestInsight } from './request-insights.types'

describe('request insights', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  function createRequest(index: number, fetchCount = 0): RequestInsight {
    return {
      requestId: `request-${index}`,
      kind: 'request',
      source: 'page',
      htmlRequestId: `page-${index}`,
      route: `/route-${index}`,
      startTime: index,
      status: 'ok',
      spans: [],
      fetches: Array.from({ length: fetchCount }, (_, fetchIndex) => ({
        durationMs: fetchIndex + 1,
        statusCode: 200,
        cacheStatus: 'miss',
        method: 'GET',
        url: `https://example.com/fetch-${fetchIndex}`,
      })),
    }
  }

  async function runWithResponse(body: unknown, args: string[]) {
    const requestedPaths: string[] = []
    const server = createServer((req, res) => {
      requestedPaths.push(req.url ?? '')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })

    try {
      const address = server.address() as AddressInfo
      const result = await next.runCommand([
        'experimental-request-insights',
        ...args,
        '--url',
        `http://127.0.0.1:${address.port}`,
      ])
      return { result, requestedPaths }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  }

  it('uses the development endpoint and reports truncated output', async () => {
    const { result, requestedPaths } = await runWithResponse(
      {
        requests: [
          createRequest(1),
          createRequest(2),
          { ...createRequest(3, 7), kind: 'instant-insights' },
        ],
      },
      ['list', '--limit', '1']
    )

    expect(result.code).toBe(0)
    expect(requestedPaths).toEqual(['/_next/development/request-insights'])
    expect(result.stdout).toContain(
      'Showing 1 of 3 retained requests (newest first).'
    )
    expect(result.stdout).toContain('/route-3')
    expect(result.stdout).toContain('Instant Insights · /route-3')
    expect(result.stdout).toContain('kind instant-insights')
    expect(result.stdout).not.toContain('/route-2')
    expect(result.stdout).toContain('showing first 5 of 7 fetches')
    expect(result.stdout).toContain('https://example.com/fetch-4')
    expect(result.stdout).not.toContain('https://example.com/fetch-5')
  })

  it('inspects one request by ID or prefix', async () => {
    const request = {
      ...createRequest(1),
      requestId: 'request-12345678',
      durationMs: 3500,
      spans: [
        {
          name: 'slow metadata fetch',
          startTime: 101,
          durationMs: 3400,
          spanId: 'span-2',
          parentSpanId: 'span-1',
        },
      ],
      fetches: [
        {
          startTime: 101,
          durationMs: 3400,
          statusCode: 200,
          cacheStatus: 'skip',
          cacheReason: 'cache: no-store',
          method: 'GET',
          url: 'https://example.com/metadata',
        },
      ],
    } satisfies RequestInsight

    const { result } = await runWithResponse({ requests: [request] }, [
      'get',
      'request-',
    ])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('request request-12345678')
    expect(result.stdout).toContain('+100 ms 3.40 s slow metadata fetch')
    expect(result.stdout).toContain('span span-2 parent span-1')
    expect(result.stdout).toContain(
      '+100 ms 3.40 s 200 skip (cache: no-store) GET https://example.com/metadata'
    )

    const json = await runWithResponse(
      { requests: [createRequest(1), request] },
      ['get', 'request-12345678', '--json']
    )
    expect(JSON.parse(json.result.stdout)).toEqual({
      request,
      instantInsights: [],
    })
  })

  it('separates cold compilation from slow fetches', async () => {
    const compile = {
      name: 'compile-path',
      startTime: 101,
      durationMs: 1200,
      attributes: { 'next.span_type': 'compile-path' },
    } satisfies RequestInsight['spans'][number]
    const fetch = {
      startTime: 101,
      durationMs: 1500,
      statusCode: 200,
      cacheStatus: 'skip',
      method: 'GET',
      url: 'https://example.com/reports',
    } satisfies RequestInsight['fetches'][number]
    const coldOnly = {
      ...createRequest(1),
      requestId: 'cold-only',
      durationMs: 1600,
      spans: [compile],
    } satisfies RequestInsight
    const coldWithFetch = {
      ...coldOnly,
      requestId: 'cold-with-fetch',
      fetches: [fetch],
    } satisfies RequestInsight

    const cold = await runWithResponse({ requests: [coldOnly] }, [
      'get',
      'cold-only',
    ])
    expect(cold.result.stdout).toContain('Treat this delay as cold compilation')

    const slow = await runWithResponse({ requests: [coldWithFetch] }, [
      'get',
      'cold-with-fetch',
    ])
    expect(slow.result.stdout).toContain(
      'Compilation took 1.20 s, but a fetch or application span took 1.50 s'
    )

    const moderate = await runWithResponse(
      {
        requests: [
          {
            ...coldWithFetch,
            requestId: 'cold-moderate-fetch',
            durationMs: 2100,
            fetches: [{ ...fetch, durationMs: 900 }],
          },
        ],
      },
      ['get', 'cold-moderate-fetch']
    )
    expect(moderate.result.stdout).toContain(
      'Compilation took 1.20 s, but a fetch or application span took 900 ms'
    )

    const enclosed = await runWithResponse(
      {
        requests: [
          {
            ...coldOnly,
            requestId: 'cold-enclosed',
            spans: [
              compile,
              {
                name: 'GET /reports',
                category: 'opentelemetry',
                startTime: 100,
                durationMs: 1600,
              },
            ],
          },
        ],
      },
      ['get', 'cold-enclosed']
    )
    expect(enclosed.result.stdout).toContain(
      'Treat this delay as cold compilation'
    )

    const incidental = await runWithResponse(
      {
        requests: [
          {
            ...coldOnly,
            requestId: 'cold-incidental',
            spans: [{ ...compile, durationMs: 40 }],
          },
        ],
      },
      ['get', 'cold-incidental']
    )
    expect(incidental.result.stdout).not.toContain('Compilation took')

    const listed = await runWithResponse({ requests: [coldOnly] }, ['list'])
    expect(listed.result.stdout).toContain(
      'slow: run `npx --no-install next experimental-request-insights get cold-onl`'
    )
  })

  it('lists bounded summaries matching a route template or URL pathname', async () => {
    const templateMatch = {
      ...createRequest(1),
      route: '/products/[slug]',
      url: '/products/red?query=redacted',
    }
    const urlMatch = {
      ...createRequest(2),
      route: '/rewritten/[slug]',
      url: '/products/blue?query=redacted',
    }

    const legacy = await runWithResponse({ requests: [templateMatch] }, [
      '--json',
    ])
    expect(legacy.result.code).toBe(0)
    expect(JSON.parse(legacy.result.stdout)).toEqual({
      requests: [templateMatch],
    })

    // Also matches the template, so `--limit 1` has to drop it.
    const olderTemplateMatch = {
      ...createRequest(4),
      route: '/products/[slug]',
      url: '/products/green?query=redacted',
    }

    const byTemplate = await runWithResponse(
      {
        requests: [
          olderTemplateMatch,
          templateMatch,
          urlMatch,
          createRequest(3),
        ],
      },
      ['list', '--route', '/products/[slug]', '--limit', '1', '--json']
    )
    const templateRequests = JSON.parse(byTemplate.result.stdout).requests
    expect(templateRequests).toEqual([
      expect.objectContaining({ requestId: templateMatch.requestId }),
    ])

    const byUrl = await runWithResponse(
      { requests: [templateMatch, urlMatch, createRequest(3)] },
      ['list', '--route', '/products/blue', '--json']
    )
    expect(JSON.parse(byUrl.result.stdout).requests).toEqual([
      expect.objectContaining({
        requestId: urlMatch.requestId,
        url: '/products/blue?query=redacted',
      }),
    ])
  })

  it('filters completed requests by duration before applying the limit', async () => {
    const slow = {
      ...createRequest(1),
      route: '/reports',
      durationMs: 2500,
    }
    const atThreshold = {
      ...createRequest(2),
      route: '/reports',
      durationMs: 2000,
    }
    const pending = {
      ...createRequest(3),
      route: '/reports',
      durationMs: undefined,
    }
    const body = { requests: [slow, atThreshold, pending] }
    const filtered = await runWithResponse(body, [
      'list',
      '--route',
      '/reports',
      '--longer-than=2s',
      '--limit',
      '1',
      '--json',
    ])
    expect(filtered.result.code).toBe(0)
    expect(JSON.parse(filtered.result.stdout).requests).toEqual([
      expect.objectContaining({ requestId: slow.requestId }),
    ])

    const empty = await runWithResponse(body, [
      'list',
      '--route',
      '/reports',
      '--longer-than=3s',
    ])
    expect(empty.result.stdout).toContain(
      'No retained requests longer than 3.00 s match "/reports".'
    )

    const invalid = await runWithResponse(body, ['list', '--longer-than=0s'])
    expect(invalid.result.code).not.toBe(0)
    expect(invalid.result.stderr).toContain('Expected a positive duration')
  })

  it.each([
    {
      id: 'missing',
      message: 'No retained request matches "missing".',
    },
    {
      id: 'request-',
      message: 'Request ID prefix "request-" is ambiguous (2 matches).',
    },
  ])('rejects an unavailable request ID: $id', async ({ id, message }) => {
    const { result } = await runWithResponse(
      { requests: [createRequest(1), createRequest(2)] },
      ['get', id]
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(message)
  })

  it('returns a request with its Instant Insights validation renders', async () => {
    const request = createRequest(1)
    const instantInsights = {
      ...createRequest(2),
      requestId: 'validation-1',
      parentRequestId: request.requestId,
      kind: 'instant-insights',
      route: '/instant',
    } satisfies RequestInsight
    const body = { requests: [request, instantInsights] }

    const byParent = await runWithResponse(body, [
      'get',
      request.requestId,
      '--json',
    ])
    expect(byParent.result.code).toBe(0)
    expect(JSON.parse(byParent.result.stdout)).toEqual({
      request,
      instantInsights: [instantInsights],
    })

    const text = await runWithResponse(body, ['get', request.requestId])
    expect(text.result.stdout).toContain('Instant Insights validation:')
    expect(text.result.stdout).toContain(`request ${instantInsights.requestId}`)

    const byId = await runWithResponse(body, [
      'get',
      instantInsights.requestId,
      '--json',
    ])
    expect(JSON.parse(byId.result.stdout)).toEqual({
      request: instantInsights,
      instantInsights: [],
    })

    const listed = await runWithResponse(body, ['list', '--json'])
    expect(JSON.parse(listed.result.stdout).requests).toContainEqual(
      expect.objectContaining({
        requestId: instantInsights.requestId,
        parentRequestId: request.requestId,
      })
    )

    // The page request completes, and is evicted, before its validation render.
    const evicted = await runWithResponse({ requests: [instantInsights] }, [
      'get',
      request.requestId,
      '--json',
    ])
    expect(evicted.result.code).toBe(0)
    expect(JSON.parse(evicted.result.stdout)).toEqual({
      request: null,
      instantInsights: [instantInsights],
    })

    const evictedText = await runWithResponse({ requests: [instantInsights] }, [
      'get',
      request.requestId,
    ])
    expect(evictedText.result.stdout).toContain(
      `Request ${request.requestId} is no longer retained.`
    )
  })

  it('prints overlapping validation renders and ambiguity candidates by their own IDs', async () => {
    const first = {
      ...createRequest(1),
      requestId: 'TDKQ5iNL-first',
      startTime: 100,
      durationMs: 50,
    }
    const second = {
      ...createRequest(2),
      requestId: 'TDKQ5iNL-second',
      parentRequestId: first.requestId,
      kind: 'instant-insights' as const,
      startTime: 125,
      durationMs: 50,
    }
    const inspected = await runWithResponse({ requests: [first, second] }, [
      'get',
      first.requestId,
    ])
    expect(inspected.result.stdout).toContain(
      `25 ms instant-insights ${second.requestId}`
    )

    const ambiguous = await runWithResponse({ requests: [first, second] }, [
      'get',
      'TDKQ5iNL',
    ])
    expect(ambiguous.result.code).toBe(1)
    expect(ambiguous.result.stderr).toContain(first.requestId)
    expect(ambiguous.result.stderr).toContain(second.requestId)

    const retained = { ...createRequest(3), requestId: 'TDKQ5iNL-third' }
    const withEvicted = await runWithResponse(
      { requests: [{ ...second, requestId: 'validation' }, retained] },
      ['get', 'TDKQ5iNL']
    )
    expect(withEvicted.result.code).toBe(1)
    expect(withEvicted.result.stderr).toContain(retained.requestId)
    expect(withEvicted.result.stderr).toContain(`${first.requestId} (evicted)`)
  })

  it.each(['localhost:3000', 'https://[', 'ftp://localhost:3000'])(
    'rejects invalid dev server URL %s',
    async (url) => {
      const result = await next.runCommand([
        'experimental-request-insights',
        'list',
        '--url',
        url,
      ])

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(
        `Invalid dev server URL "${url}". Pass a valid HTTP or HTTPS URL.`
      )
    }
  )

  it.each([
    { body: { requests: null }, args: ['list', '--json'] },
    { body: { requests: [{ fetches: null }] }, args: ['list'] },
  ])('rejects malformed responses', async ({ body, args }) => {
    const { result } = await runWithResponse(body, args)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'expected requests and fetches to be arrays'
    )
  })

  it('keeps config logs and open handles out of JSON lookup', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ requests: [createRequest(1)] }))
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })

    const originalConfig = await next.readFile('next.config.js')
    try {
      const address = server.address() as AddressInfo
      await next.patchFile(
        'next.config.js',
        `const { createServer } = require('http')
const fs = require('fs')
const path = require('path')
process.stdout.write('request-insights config banner\\n')
fs.writeFileSync(
  path.join(__dirname, 'observed-node-env.txt'),
  String(process.env.NODE_ENV)
)
createServer(() => {}).listen(0, '127.0.0.1')
module.exports = { distDir: 'build' }
`
      )
      await next.patchFile(
        'build/dev/lock',
        JSON.stringify({
          pid: process.pid,
          port: address.port,
          hostname: '127.0.0.1',
          appUrl: `http://127.0.0.1:${address.port}`,
          startedAt: Date.now(),
        })
      )

      const result = await next.runCommand(
        ['experimental-request-insights', 'list', '--json'],
        { signal: AbortSignal.timeout(15_000) }
      )

      expect(result.code).toBe(0)
      expect(result.stderr).toContain('request-insights config banner')
      expect(JSON.parse(result.stdout).requests).toHaveLength(1)
      expect(await next.readFile('observed-node-env.txt')).toBe('development')
    } finally {
      await next.patchFile('next.config.js', originalConfig)
      await next.remove('build').catch(() => {})
      await next.deleteFile('observed-node-env.txt').catch(() => {})
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  it('exits cleanly when config fails after opening a handle', async () => {
    await next.patchFile(
      'next.config.js',
      `require('http').createServer(() => {}).listen(0, '127.0.0.1')
throw new Error('request-insights test config failed')
`,
      async () => {
        const result = await next.runCommand(
          ['experimental-request-insights', 'list', '--json'],
          { signal: AbortSignal.timeout(15_000) }
        )
        expect(result.code).toBe(1)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('request-insights test config failed')
        expect(result.stderr).toContain('Pass --url to skip discovery')
      }
    )
  })
})
