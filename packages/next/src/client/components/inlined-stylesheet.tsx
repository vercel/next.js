'use client'

import React from 'react'

export interface InlinedStylesheetProps {
  href: string
  precedence: string
  nonce?: string
  crossOrigin?: React.ComponentProps<'link'>['crossOrigin']
  content: string
}

// The same escaping as React DOM's escapeSelectorAttributeValueInsideDoubleQuotes,
// which it does not export, so the selector below matches the one React uses
// to adopt a hoisted <style> by its data-href.
function escapeSelectorAttributeValue(value: string): string {
  return value.replace(
    /[\n"\\]/g,
    (char) => `\\${char.charCodeAt(0).toString(16)} `
  )
}

/**
 * A stylesheet that `experimental.inlineCss` inlines into the document.
 *
 * The server renders the inlined CSS text as a hoisted <style>, exactly as
 * before, so the HTML document is unchanged. On the client, the same
 * stylesheet may also arrive as a <link> from a live RSC response — for
 * example when a route's layout renders it while the page is still
 * streaming. React keys <style href> and <link href> by the same href in
 * its hoistableStyles map, so rendering the <style> with its CSS text as
 * children after a <link> for the same href was registered throws React
 * error #137 ("link is a void element tag and must neither have `children`
 * nor use `dangerouslySetInnerHTML`").
 *
 * To avoid that, the client only renders the <style> when the document
 * already holds it (after hydration, or after a previous navigation); the
 * empty <style> is then adopted by React by data-href and its children are
 * never reconciled. Otherwise it renders a <link> to the CSS file, which
 * React deduplicates against any <link> for the same href.
 *
 * Unlike the approach in #98397, the CSS text stays in the RSC payload
 * (this fixes only the <style>/<link> mismatch, not the payload size);
 * the text is only used by the server render.
 */
export function InlinedStylesheet({
  href,
  precedence,
  nonce,
  crossOrigin,
  content,
}: InlinedStylesheetProps): React.ReactNode {
  if (typeof document === 'undefined') {
    return (
      <style href={href} precedence={precedence} nonce={nonce}>
        {content}
      </style>
    )
  }

  if (
    document.querySelector(
      `style[data-href~="${escapeSelectorAttributeValue(href)}"]`
    ) !== null
  ) {
    return <style href={href} precedence={precedence} nonce={nonce} />
  }

  return (
    <link
      rel="stylesheet"
      href={href}
      precedence={precedence}
      crossOrigin={crossOrigin}
      nonce={nonce}
    />
  )
}
