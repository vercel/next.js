import type { IncomingMessage, ServerResponse } from 'http'
import { HTML_CONTENT_TYPE_HEADER } from '../lib/constants'
import { buildCachedMarkdown } from './lib/markdown-for-agents/cache'
import {
  normalizeMarkdownAgentsConfig,
  type MarkdownAgentsConfig,
} from './lib/markdown-for-agents/config'
import RenderResult from './render-result'
import { sendRenderResult } from './send-payload'

// The prerendered PPR shell: the dynamic hole is still a fallback.
const SHELL_HTML =
  '<html><body><h1>Streamed</h1><p>Loading dynamic section</p></body></html>'
// The same document after the dynamic hole was resumed for this request.
const RESUMED_HTML =
  '<html><body><h1>Streamed</h1><p>Loading dynamic section</p>' +
  '<div hidden id="S:0"><p>Dynamic section for this request</p></div>' +
  '</body></html>'

function dynamicResult(html: string) {
  return new RenderResult(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(html))
        controller.close()
      },
    }),
    { contentType: HTML_CONTENT_TYPE_HEADER, metadata: {} }
  )
}

async function send(options: {
  result: RenderResult
  markdownAgents: MarkdownAgentsConfig
  precomputedMarkdown?: string
}) {
  const req = {
    url: '/streamed',
    method: 'GET',
    headers: { accept: 'text/markdown' },
  } as unknown as IncomingMessage

  const headers = new Map<string, unknown>()
  let body: unknown
  const res = {
    statusCode: 200,
    finished: false,
    headersSent: false,
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value)
      return res
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    removeHeader(name: string) {
      headers.delete(name.toLowerCase())
    },
    end(chunk?: unknown) {
      body = chunk
      res.finished = true
    },
  }

  await sendRenderResult({
    req,
    res: res as unknown as ServerResponse,
    result: options.result,
    generateEtags: false,
    poweredByHeader: false,
    cacheControl: undefined,
    markdownAgents: options.markdownAgents,
    precomputedMarkdown: options.precomputedMarkdown,
  })

  return {
    contentType: headers.get('content-type'),
    body: typeof body === 'string' ? body : String(body),
  }
}

describe('sendRenderResult with markdownAgents', () => {
  it('serves cached Markdown for a static result', async () => {
    const { contentType, body } = await send({
      result: RenderResult.fromStatic(SHELL_HTML, HTML_CONTENT_TYPE_HEADER),
      markdownAgents: true,
      precomputedMarkdown: '# Cached\n',
    })
    expect(contentType).toContain('text/markdown')
    expect(body).toBe('# Cached\n')
  })

  it('converts the resumed HTML on a PPR resume without page.md', async () => {
    // prefer-authored with no sibling file: the prerender must not leave
    // shell-derived Markdown in the cache entry for the resume to replay.
    const config = normalizeMarkdownAgentsConfig(true)
    const precomputedMarkdown = buildCachedMarkdown({
      html: SHELL_HTML,
      url: '/streamed',
      config,
      authored: {},
      postponed: 'postponed-state',
    })
    expect(precomputedMarkdown).toBeUndefined()

    const { contentType, body } = await send({
      result: dynamicResult(RESUMED_HTML),
      markdownAgents: true,
      precomputedMarkdown,
    })
    expect(contentType).toContain('text/markdown')
    expect(body).toContain('# Streamed')
    expect(body).toContain('Dynamic section for this request')
  })

  it('serves cached authored Markdown on a PPR resume', async () => {
    // page.md is not on disk at request time (no `dir`), only in the cache.
    const config = normalizeMarkdownAgentsConfig(true)
    const precomputedMarkdown = buildCachedMarkdown({
      html: SHELL_HTML,
      url: '/streamed',
      config,
      authored: { markdown: '# Authored\n' },
      postponed: 'postponed-state',
    })
    expect(precomputedMarkdown).toBe('# Authored\n')

    const { contentType, body } = await send({
      result: dynamicResult(RESUMED_HTML),
      markdownAgents: true,
      precomputedMarkdown,
    })
    expect(contentType).toContain('text/markdown')
    expect(body).toBe('# Authored\n')
  })

  it('reconverts a dynamic result in auto mode', async () => {
    const { contentType, body } = await send({
      result: dynamicResult(RESUMED_HTML),
      markdownAgents: { enabled: true, mode: 'auto' },
      precomputedMarkdown: '# Stale\n',
    })
    expect(contentType).toContain('text/markdown')
    expect(body).not.toContain('Stale')
    expect(body).toContain('Dynamic section for this request')
  })
})
