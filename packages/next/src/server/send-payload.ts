import type { IncomingMessage, ServerResponse } from 'http'
import type RenderResult from './render-result'
import type { CacheControl } from './lib/cache-control'
import type { MarkdownAgentsConfig } from './lib/markdown-for-agents/config'

import { isResSent } from '../shared/lib/utils'
import { generateETag } from './lib/etag'
import fresh from 'next/dist/compiled/fresh'
import { getCacheControlHeader } from './lib/cache-control'
import {
  HTML_CONTENT_TYPE_HEADER,
  MARKDOWN_CONTENT_TYPE_HEADER,
} from '../lib/constants'
import { getRequestMeta } from './request-meta'
import {
  appendVary,
  negotiateRepresentation,
} from './lib/markdown-for-agents/accept'
import { canonicalPagePath } from './lib/markdown-for-agents/actions'
import { loadAuthoredRepresentation } from './lib/markdown-for-agents/authored'
import { normalizeMarkdownConfig } from './lib/markdown-for-agents/config'
import { estimateTokens } from './lib/markdown-for-agents/html-to-markdown'
import {
  representationsForMode,
  shouldBufferHtmlForAgents,
  transformPageRepresentation,
} from './lib/markdown-for-agents/transform'

export function sendEtagResponse(
  req: IncomingMessage,
  res: ServerResponse,
  etag: string | undefined
): boolean {
  if (etag) {
    /**
     * The server generating a 304 response MUST generate any of the
     * following header fields that would have been sent in a 200 (OK)
     * response to the same request: Cache-Control, Content-Location, Date,
     * ETag, Expires, and Vary. https://tools.ietf.org/html/rfc7232#section-4.1
     */
    res.setHeader('ETag', etag)
  }

  if (fresh(req.headers, { etag })) {
    res.statusCode = 304
    res.end()
    return true
  }

  return false
}

export async function sendRenderResult({
  req,
  res,
  result,
  generateEtags,
  poweredByHeader,
  cacheControl,
  markdownAgents,
  dir,
  page,
  precomputedMarkdown,
}: {
  req: IncomingMessage
  res: ServerResponse
  result: RenderResult
  generateEtags: boolean
  poweredByHeader: boolean
  cacheControl: CacheControl | undefined
  markdownAgents?: MarkdownAgentsConfig
  dir?: string
  page?: string
  /** Prerendered Markdown from the App page cache. */
  precomputedMarkdown?: string
}): Promise<void> {
  if (isResSent(res)) {
    return
  }

  if (poweredByHeader && result.contentType === HTML_CONTENT_TYPE_HEADER) {
    res.setHeader('X-Powered-By', 'Next.js')
  }

  // If cache control is already set on the response we don't
  // override it to allow users to customize it via next.config
  if (cacheControl && !res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', getCacheControlHeader(cacheControl))
  }

  let payload: string | null = result.isDynamic
    ? null
    : result.toUnchunkedString()
  let markdownApplied = false

  const markdownAgentsConfig = normalizeMarkdownConfig(markdownAgents)
  const isRsc = Boolean(getRequestMeta(req, 'isRSCRequest'))
  const forced = getRequestMeta(req, 'markdownRepresentation')
  const acceptHeader =
    typeof req.headers.accept === 'string' ? req.headers.accept : undefined
  if (
    markdownAgentsConfig.enabled &&
    !isRsc &&
    result.contentType === HTML_CONTENT_TYPE_HEADER
  ) {
    // Always vary HTML routes when the feature is on so a cached HTML
    // response is not reused for Accept: text/markdown.
    res.setHeader(
      'Vary',
      appendVary(
        res.getHeader('Vary') as string | string[] | undefined,
        'Accept'
      )
    )
  }
  if (
    markdownAgentsConfig.enabled &&
    !isRsc &&
    result.contentType === HTML_CONTENT_TYPE_HEADER
  ) {
    const match = getRequestMeta(req, 'match')
    const authored = dir
      ? await loadAuthoredRepresentation({
          dir,
          pageFilename: match?.definition.filename,
          page: match?.definition.page || page,
        })
      : {}
    const url = canonicalPagePath((req.url || '/').split('?')[0] || '/')
    // Markdown cached next to the HTML is either authored (`page.md` /
    // `page.txt`) or was converted from a complete prerendered document.
    // `buildCachedMarkdown` never caches Markdown converted from a PPR shell,
    // so a PPR resume reconverts the resumed HTML unless the page has authored
    // Markdown. `auto` mode always follows the HTML of this response, so a
    // dynamic result (SSR or PPR resume) converts again there as well.
    const cachedMarkdown =
      precomputedMarkdown &&
      (!result.isDynamic || markdownAgentsConfig.mode !== 'auto')
        ? precomputedMarkdown
        : undefined
    // Prerender copies page.md into the cache slot. Offer markdown from that
    // payload even when the source file is not on disk at request time
    // (`mode: 'authored'`).
    const authoredForChoice = cachedMarkdown
      ? { ...authored, markdown: authored.markdown ?? cachedMarkdown }
      : authored
    const available = representationsForMode(
      markdownAgentsConfig,
      authoredForChoice
    )
    const chosen =
      markdownAgentsConfig.suffix && forced && available.includes(forced)
        ? forced
        : negotiateRepresentation(acceptHeader, available)
    const wantsAlternate = Boolean(chosen && chosen !== 'html')

    if (wantsAlternate) {
      if (chosen === 'markdown' && cachedMarkdown) {
        const originalHtml = payload
        payload = cachedMarkdown
        markdownApplied = true
        res.setHeader('Content-Type', MARKDOWN_CONTENT_TYPE_HEADER)
        if (markdownAgentsConfig.tokenHeaders) {
          res.setHeader(
            'x-markdown-tokens',
            String(estimateTokens(cachedMarkdown))
          )
          if (originalHtml) {
            res.setHeader(
              'x-original-tokens',
              String(estimateTokens(originalHtml))
            )
          }
        }
        res.removeHeader('ETag')
        res.removeHeader('Last-Modified')
      } else {
        let html = payload ?? ''
        let consumedDynamic = false
        if (
          shouldBufferHtmlForAgents(
            markdownAgentsConfig,
            authoredForChoice,
            chosen
          ) &&
          result.isDynamic &&
          payload === null
        ) {
          html = await result.toUnchunkedString(true)
          consumedDynamic = true
        }

        const transformed = transformPageRepresentation({
          accept: acceptHeader,
          html,
          url,
          config: markdownAgentsConfig,
          authored: authoredForChoice,
          forced: markdownAgentsConfig.suffix ? (forced ?? null) : null,
        })
        if (transformed) {
          payload = transformed.body
          markdownApplied = true
          res.setHeader('Content-Type', transformed.contentType)
          if (transformed.markdownTokens != null) {
            res.setHeader(
              'x-markdown-tokens',
              String(transformed.markdownTokens)
            )
          }
          if (transformed.originalTokens != null) {
            res.setHeader(
              'x-original-tokens',
              String(transformed.originalTokens)
            )
          }
          res.removeHeader('ETag')
          res.removeHeader('Last-Modified')
        } else if (consumedDynamic) {
          // The render stream is spent. Send the HTML we already read —
          // never pipeToNodeResponse on a consumed stream.
          payload = html
        }
      }
    }
  }

  if (generateEtags && payload !== null) {
    const etag = generateETag(payload)
    if (sendEtagResponse(req, res, etag)) {
      return
    }
  }

  if (!res.getHeader('Content-Type') && result.contentType) {
    res.setHeader('Content-Type', result.contentType)
  }

  if (payload) {
    res.setHeader('Content-Length', Buffer.byteLength(payload))
  }

  if (req.method === 'HEAD') {
    res.end(null)
    return
  }

  if (payload !== null) {
    res.end(payload)
    return
  }

  if (markdownApplied) {
    return
  }

  // Pipe the render result to the response after we get a writer for it.
  await result.pipeToNodeResponse(res)
}
