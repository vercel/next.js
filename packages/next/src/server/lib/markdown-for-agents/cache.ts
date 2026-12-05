import type { AuthoredRepresentation } from './authored'
import type { NormalizedMarkdownConfig } from './config'
import {
  shouldBufferHtmlForAgents,
  transformPageRepresentation,
} from './transform'

/**
 * Build the Markdown body to store next to HTML/RSC on an App page cache
 * entry. Static and ISR renders call this once; dynamic renders leave it
 * empty and convert at request time.
 *
 * A cached body is replayed for every request served from the entry, so it
 * must not depend on HTML that a request can change. When the prerender
 * postponed (PPR), `html` is only the static shell and every request resumes
 * it with dynamic content. Markdown converted from that shell would be stale,
 * so only authored Markdown (`page.md` / `page.txt`) is cached then, and the
 * request path converts the resumed HTML instead.
 */
export function buildCachedMarkdown(options: {
  html: string
  url: string
  config: NormalizedMarkdownConfig
  authored: AuthoredRepresentation
  /** PPR postponed state of this prerender, if it has dynamic holes. */
  postponed?: string | null
}): string | undefined {
  if (!options.config.enabled || !options.html) {
    return undefined
  }
  if (
    options.postponed != null &&
    shouldBufferHtmlForAgents(options.config, options.authored, 'markdown')
  ) {
    return undefined
  }
  return transformPageRepresentation({
    accept: 'text/markdown',
    html: options.html,
    url: options.url,
    config: options.config,
    authored: options.authored,
  })?.body
}
