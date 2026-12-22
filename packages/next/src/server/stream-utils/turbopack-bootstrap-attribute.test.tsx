/* eslint-disable @next/internal/no-ambiguous-jsx -- This test renders React DOM server output directly, outside next-server. */
import React from 'react'
import { renderToReadableStream, resume } from 'react-dom/server.edge'
import { prerender } from 'react-dom/static.edge'
import {
  createTurbopackBootstrapAttributeRewriter,
  createTurbopackBootstrapAttributeTransformStream,
  type TurbopackBootstrapScript,
} from './turbopack-bootstrap-attribute'
import {
  continueDynamicHTMLResume,
  createHeadInsertionTransformStream,
} from './node-web-streams-helper'

const SRC = '/_next/static/chunks/turbopack-runtime.js?dpl=a&b=c'
const ESCAPED_SRC = '/_next/static/chunks/turbopack-runtime.js?dpl=a&amp;b=c'
const BOOTSTRAP_DATA = '[["static/chunks/a.js"],[1]]'
const ATTRIBUTE = ` data-turbopack-bootstrap="${BOOTSTRAP_DATA.replace(
  /"/g,
  '&quot;'
)}"`

async function readAll(stream: ReadableStream<Uint8Array>) {
  let html = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    html += decoder.decode(chunk, { stream: true })
  }
  return html + decoder.decode()
}

function rewrite(
  script: TurbopackBootstrapScript,
  chunks: Uint8Array[]
): string {
  const rewriter = createTurbopackBootstrapAttributeRewriter(script)
  const parts = chunks.flatMap((chunk) => rewriter.push(chunk))
  parts.push(...rewriter.flush())
  return Buffer.concat(parts).toString()
}

function Document({ children }: { children?: React.ReactNode }) {
  return (
    <html>
      <head />
      <body>
        <p>shell</p>
        {children}
      </body>
    </html>
  )
}

type RenderOptions = {
  nonce?: string
  integrity?: string
  crossOrigin?: 'anonymous' | 'use-credentials'
  children?: React.ReactNode
}

async function renderDocument({
  nonce,
  integrity,
  crossOrigin,
  children,
}: RenderOptions) {
  const stream = await renderToReadableStream(<Document>{children}</Document>, {
    nonce,
    bootstrapScripts: [{ src: SRC, integrity, crossOrigin }],
  })
  return readAll(stream)
}

function scriptFor(
  options: RenderOptions,
  nonce = options.nonce
): TurbopackBootstrapScript {
  return {
    src: SRC,
    integrity: options.integrity,
    crossOrigin: options.crossOrigin,
    nonce,
    bootstrapData: BOOTSTRAP_DATA,
  }
}

/** React's bootstrap tag, located by the attributes React writes after it. */
function bootstrapTagStart(html: string) {
  const start = html.lastIndexOf(`<script src="${ESCAPED_SRC}"`)
  expect(start).toBeGreaterThan(-1)
  expect(html.indexOf('async=""></script>', start)).toBeGreaterThan(start)
  return start
}

function decorate(html: string) {
  const insertAt =
    bootstrapTagStart(html) + `<script src="${ESCAPED_SRC}"`.length
  return html.slice(0, insertAt) + ATTRIBUTE + html.slice(insertAt)
}

describe('Turbopack bootstrap attribute rewrite', () => {
  const variants: RenderOptions[] = [
    {},
    { nonce: 'n0nce' },
    { integrity: 'sha256-abc' },
    { crossOrigin: 'anonymous' },
    { crossOrigin: 'use-credentials' },
    {
      nonce: 'n0nce',
      integrity: 'sha256-abc',
      crossOrigin: 'anonymous',
    },
  ]

  it.each(variants)(
    'decorates React’s bootstrap script once for %j',
    async (options) => {
      const html = await renderDocument(options)
      const expected = decorate(html)
      // React preloads the bootstrap script in the head; that isn't decorated.
      expect(html).toMatch(
        new RegExp(
          `<link rel="preload" as="script"[^>]* href="${ESCAPED_SRC.replace(
            /[.?]/g,
            '\\$&'
          )}"`
        )
      )

      const bytes = Buffer.from(html)
      expect(rewrite(scriptFor(options), [bytes])).toBe(expected)
      expect(
        await readAll(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes)
              controller.close()
            },
          }).pipeThrough(
            createTurbopackBootstrapAttributeTransformStream(scriptFor(options))
          )
        )
      ).toBe(expected)
    }
  )

  it.each(variants)(
    'handles the tag split at every byte boundary for %j',
    async (options) => {
      const html = await renderDocument(options)
      const expected = decorate(html)
      const bytes = Buffer.from(html)
      const tagStart = bootstrapTagStart(html)
      const tagEnd = html.indexOf('</script>', tagStart) + '</script>'.length
      for (let i = tagStart - 2; i <= tagEnd + 2; i++) {
        expect(
          rewrite(scriptFor(options), [bytes.subarray(0, i), bytes.subarray(i)])
        ).toBe(expected)
        for (let j = i + 1; j <= tagEnd + 2; j += 7) {
          expect(
            rewrite(scriptFor(options), [
              bytes.subarray(0, i),
              bytes.subarray(i, j),
              bytes.subarray(j),
            ])
          ).toBe(expected)
        }
      }
      // One byte at a time.
      expect(
        rewrite(
          scriptFor(options),
          Array.from(bytes, (byte) => Uint8Array.of(byte))
        )
      ).toBe(expected)
    }
  )

  it('handles splits inside the nonce when React rendered without one', async () => {
    // The tag without the nonce is a prefix of the tag with it.
    const html = await renderDocument({})
    const expected = decorate(html)
    const bytes = Buffer.from(html)
    const tagStart = bootstrapTagStart(html)
    const tagEnd = html.indexOf('</script>', tagStart) + '</script>'.length
    for (let i = tagStart; i <= tagEnd; i++) {
      expect(
        rewrite(scriptFor({}, 'n0nce'), [
          bytes.subarray(0, i),
          bytes.subarray(i),
        ])
      ).toBe(expected)
    }
  })

  it('keeps the decorated tag whole for transforms that insert between chunks', async () => {
    const options = { nonce: 'n0nce', integrity: 'sha256-abc' }
    const html = await renderDocument(options)
    const bytes = Buffer.from(html)
    const output = await readAll(
      new ReadableStream<Uint8Array>({
        start(controller) {
          // One byte at a time, so every byte of the tag is a separate input.
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
          controller.close()
        },
      })
        .pipeThrough(
          createTurbopackBootstrapAttributeTransformStream(scriptFor(options))
        )
        .pipeThrough(
          createHeadInsertionTransformStream(async () => '<style></style>')
        )
    )
    const tagStart = bootstrapTagStart(html)
    const tag = html.slice(
      tagStart,
      html.indexOf('</script>', tagStart) + '</script>'.length
    )
    const insertAt = `<script src="${ESCAPED_SRC}"`.length
    expect(output).toContain(
      tag.slice(0, insertAt) + ATTRIBUTE + tag.slice(insertAt)
    )
  })

  it('only decorates the tag React serialized', async () => {
    // Raw HTML with the same `src` but not React's bootstrap serialization.
    const decoy = `<script src="${ESCAPED_SRC}" data-other=""></script>`
    const options = { nonce: 'n0nce' }
    const html = await renderDocument({
      ...options,
      children: <div dangerouslySetInnerHTML={{ __html: decoy }} />,
    })
    const output = rewrite(scriptFor(options), [Buffer.from(html)])
    expect(output).toContain(decoy)
    expect(output.split('data-turbopack-bootstrap=')).toHaveLength(2)
    expect(output).toBe(decorate(html))
  })

  it('matches the tag without the nonce when React rendered without one', async () => {
    // e.g. prerenders, whose React render options have no nonce.
    const html = await renderDocument({})
    expect(rewrite(scriptFor({}, 'n0nce'), [Buffer.from(html)])).toBe(
      decorate(html)
    )
  })

  it('leaves the stream unchanged when there is no matching tag', async () => {
    const html = await renderDocument({ nonce: 'other' })
    expect(rewrite(scriptFor({}, 'n0nce'), [Buffer.from(html)])).toBe(html)
  })

  it('decorates the bootstrap script written by the resume of an empty prelude', async () => {
    const options = { nonce: 'n0nce', integrity: 'sha256-abc' }
    const never = new Promise<never>(() => {})
    function Blocked(): React.ReactNode {
      return React.use(never)
    }

    // Nothing outside a Suspense boundary can complete, so the prelude has no
    // shell and React keeps the bootstrap script for the resume.
    const controller = new AbortController()
    const prerendering = prerender(
      <Document>
        <Blocked />
      </Document>,
      {
        signal: controller.signal,
        bootstrapScripts: [{ src: SRC, integrity: options.integrity }],
        onError() {},
      }
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    const { prelude, postponed } = await prerendering
    expect(await readAll(prelude)).toBe('')
    expect(postponed).not.toBeNull()

    const resumed = await resume(
      <Document />,
      JSON.parse(JSON.stringify(postponed)),
      { nonce: options.nonce }
    )
    // Through the resume pipeline that renders HTML, as app-render does.
    const output = await readAll(
      await continueDynamicHTMLResume(resumed, {
        delayDataUntilFirstHtmlChunk: true,
        inlinedDataStream: new ReadableStream({
          start(dataController) {
            dataController.close()
          },
        }),
        getServerInsertedHTML: async () => '',
        getServerInsertedMetadata: async () => '',
        deploymentId: undefined,
        turbopackBootstrap: scriptFor(options),
      })
    )
    expect(output.split('data-turbopack-bootstrap=')).toHaveLength(2)
    expect(output).toBe(decorate(output.replace(ATTRIBUTE, '')))
  })
})
