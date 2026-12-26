import type { CssResource } from '../../build/webpack/plugins/flight-manifest-plugin'
import { encodeURIPath } from '../../shared/lib/encode-uri-path'
import type { AppRenderContext } from './app-render'
import { getAssetQueryString } from './get-asset-query-string'
import type { PreloadCallbacks } from './types'

/**
 * Abstracts the rendering of CSS files based on whether they are inlined or not.
 * For inlined CSS, renders an <InlinedStylesheet> reference: the server renders
 * it as a <style> tag with the CSS content directly embedded, while the client
 * renders a <link> tag when the stylesheet is not yet in the document. Rendering
 * the inlined text as a <style> in a client navigation is unsafe: React keys
 * <style href> and <link href> by the same href in its hoistableStyles map, so
 * if a <link> for the same stylesheet was already registered by a live RSC
 * response (for example the layout of a route whose page is still streaming),
 * applying the <style>'s props — including the CSS text as children — to it
 * throws React error #137 ("link is a void element tag...").
 * For external CSS files, renders a <link> tag pointing to the CSS file.
 */
export function renderCssResource(
  entryCssFiles: Iterable<CssResource>,
  ctx: AppRenderContext,
  preloadCallbacks?: PreloadCallbacks
) {
  const {
    componentMod: { createElement },
  } = ctx
  const elements: React.ReactNode[] = []
  let index = 0
  for (const entryCssFile of entryCssFiles) {
    // `Precedence` is an opt-in signal for React to handle resource
    // loading and deduplication, etc. It's also used as the key to sort
    // resources so they will be injected in the correct order.
    // During HMR, it's critical to use different `precedence` values
    // for different stylesheets, so their order will be kept.
    // https://github.com/facebook/react/pull/25060
    const precedence =
      process.env.NODE_ENV === 'development'
        ? 'next_' + entryCssFile.path
        : 'next'

    // In dev, Safari and Firefox will cache the resource during HMR:
    // - https://github.com/vercel/next.js/issues/5860
    // - https://bugs.webkit.org/show_bug.cgi?id=187726
    // Because of this, we add a `?v=` query to bypass the cache during
    // development. We need to also make sure that the number is always
    // increasing.
    const fullHref = `${ctx.assetPrefix}/_next/${encodeURIPath(
      entryCssFile.path
    )}${getAssetQueryString(ctx, true)}`

    if (entryCssFile.inlined && !ctx.parsedRequestHeaders.isRSCRequest) {
      elements.push(
        createElement(ctx.componentMod.InlinedStylesheet, {
          key: index,
          href: fullHref,
          precedence: precedence,
          nonce: ctx.nonce,
          crossOrigin: ctx.renderOpts.crossOrigin,
          content: entryCssFile.content,
        })
      )
    } else {
      preloadCallbacks?.push(() => {
        ctx.componentMod.preloadStyle(
          fullHref,
          ctx.renderOpts.crossOrigin,
          ctx.nonce
        )
      })

      elements.push(
        createElement('link', {
          key: index,
          rel: 'stylesheet',
          href: fullHref,
          precedence: precedence,
          crossOrigin: ctx.renderOpts.crossOrigin,
          nonce: ctx.nonce,
        })
      )
    }
    index++
  }
  return elements
}
