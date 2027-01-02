import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { load } from 'cheerio'
import {
  chainStreams,
  continueDynamicHTMLResumeNode,
  continueFizzStream,
  createNodeInlinedDataStream,
} from 'next/dist/server/app-render/stream-ops.node'
import { ReactServerResult } from 'next/dist/server/app-render/app-render-prerender-utils'
import {
  htmlEscapeAttributeString,
  htmlEscapeJsonString,
} from 'next/dist/shared/lib/htmlescape'

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    expect(Buffer.isBuffer(chunk)).toBe(true)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function decodeScripts(html: Buffer): Array<[number, string?]> {
  const self = { __next_f: [] as Array<[number, string?]> }
  const scripts = html.toString().matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)
  for (const script of scripts) {
    runInNewContext(script[1], { self })
  }
  return self.__next_f
}

function decodePayloads(
  html: Buffer,
  externalBrowserRuntime: boolean
): Array<[number, string?]> {
  if (!externalBrowserRuntime) {
    return decodeScripts(html)
  }

  const $ = load(html.toString())
  expect($('script')).toHaveLength(0)
  expect(html.toString()).not.toContain('<script')
  const payloads: Array<[number, string?]> = []
  $('template[data-next-flight]').each((_, template) => {
    payloads.push(JSON.parse($(template).attr('data-next-flight')!))
  })
  return payloads
}

describe('Node inline Flight data', () => {
  describe.each([false, true])(
    'externalBrowserRuntime: %s',
    (externalBrowserRuntime) => {
      // E2E tests exercise real Flight rendering and hydration. These inputs force
      // chunk boundaries that a real server cannot reliably produce on demand.
      it.each([
        {
          name: 'UTF-8 split between adjacent byte chunks',
          chunks: [
            Buffer.from([0xf0, 0x9f]),
            Buffer.from([0x98, 0x80]),
            'tail',
          ],
        },
        {
          name: 'an invalid UTF-8 view with a nonzero byte offset',
          chunks: [
            'head',
            new Uint8Array([17, 0, 255, 128, 18]).subarray(1, 4),
            'tail',
          ],
        },
        {
          name: 'BOMs in both text and byte chunks',
          chunks: ['\ufefftext', Buffer.from('\ufeffbytes')],
        },
        {
          name: 'script delimiters and escapes split between text chunks',
          chunks: [
            '<',
            '/script',
            '>&',
            '\\',
            'u2028',
            '\u2028\u2029',
            '"',
            '\n',
          ],
        },
        {
          name: 'attribute delimiters and entities',
          chunks: [
            '"\'&quot;&amp;',
            '</template><script>alert("flight")</script>',
          ],
        },
      ])('preserves the bytes of $name', async ({ chunks }) => {
        const source = new PassThrough({ objectMode: true })
        for (const chunk of chunks) source.write(chunk)
        source.end()

        const html = await collect(
          createNodeInlinedDataStream(
            source,
            undefined,
            null,
            externalBrowserRuntime
          ) as Readable
        )
        const received = Buffer.concat(
          decodePayloads(html, externalBrowserRuntime)
            .filter(([tag]) => tag === 1 || tag === 3)
            .map(([tag, value]) =>
              Buffer.from(value!, tag === 1 ? 'utf8' : 'base64')
            )
        )
        const expected = Buffer.concat(
          chunks.map((chunk) =>
            typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          )
        )
        expect(received).toEqual(expected)
      })

      it.each([
        null,
        false,
        0,
        '',
        { value: '"\'&quot;&</template></script>\ufeff😀' },
      ])('preserves bootstrap and form state %j', async (formState) => {
        const source = new PassThrough({ objectMode: true })
        source.end()
        const html = await collect(
          createNodeInlinedDataStream(
            source,
            'a"é',
            formState,
            externalBrowserRuntime
          ) as Readable
        )
        expect(decodePayloads(html, externalBrowserRuntime)).toEqual(
          formState === null ? [[0]] : [[0], [2, formState]]
        )
      })

      it('keeps UTF-8 split across separate availability batches as binary', async () => {
        const source = new PassThrough({ objectMode: true })
        const html = createNodeInlinedDataStream(
          source,
          undefined,
          null,
          externalBrowserRuntime
        ) as Readable
        const output: Buffer[] = []
        html.on('data', (chunk) => output.push(chunk))
        await once(html, 'data')
        for (const bytes of [
          Buffer.from([0xf0, 0x9f]),
          Buffer.from([0x98, 0x80]),
        ]) {
          const data = once(html, 'data')
          source.write(bytes)
          await data
        }
        const end = once(html, 'end')
        source.end()
        await end
        expect(
          decodePayloads(Buffer.concat(output), externalBrowserRuntime)
        ).toEqual([[0], [3, '8J8='], [3, 'mIA=']])
      })

      it('inlines runtime prefetch stream chunks and close marker separately from main Flight data', async () => {
        const source = new PassThrough({ objectMode: true })
        source.write('main-flight-chunk')
        source.end()

        const runtimeChunks = [
          Buffer.from('~0:["hello","</script><template>&"]'),
          new Uint8Array([0xff, 0x00, 0xfe, 0x80]),
          Buffer.from('trailing-utf8-😀'),
        ]
        const runtimePrefetchStream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of runtimeChunks) {
              controller.enqueue(chunk)
            }
            controller.close()
          },
        })

        const html = await collect(
          createNodeInlinedDataStream(
            source,
            'a"é',
            null,
            externalBrowserRuntime,
            runtimePrefetchStream
          ) as Readable
        )

        const payloads = decodePayloads(html, externalBrowserRuntime) as Array<
          [number, ...any[]]
        >
        expect(payloads[0]).toEqual([0])
        expect(payloads[1]).toEqual([4])
        expect(payloads[2]).toEqual([1, 'main-flight-chunk'])
        expect(payloads[payloads.length - 1]).toEqual([4, 0])

        const runtimePayloads = payloads.slice(3, -1)
        const received = Buffer.concat(
          runtimePayloads.map(([, kind, value]) =>
            Buffer.from(value, kind === 1 ? 'utf8' : 'base64')
          )
        )
        expect(received).toEqual(Buffer.concat(runtimeChunks))
      })

      it('closes runtime prefetch stream gracefully if the runtime prefetch errors', async () => {
        const source = new PassThrough({ objectMode: true })
        source.write('main-flight-chunk')
        source.end()

        const runtimePrefetchStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('~partial'))
            controller.error(new Error('runtime prefetch failed'))
          },
        })

        const html = await collect(
          createNodeInlinedDataStream(
            source,
            undefined,
            null,
            externalBrowserRuntime,
            runtimePrefetchStream
          ) as Readable
        )

        const payloads = decodePayloads(html, externalBrowserRuntime) as Array<
          [number, ...any[]]
        >
        expect(payloads[0]).toEqual([0])
        expect(payloads[1]).toEqual([4])
        expect(payloads[2]).toEqual([1, 'main-flight-chunk'])
        expect(payloads[payloads.length - 1]).toEqual([4, 0])
      })

      it('coalesces Promise<Uint8Array[]> runtime prefetch chunks into one payload and supports shell reuse', async () => {
        const source1 = new PassThrough({ objectMode: true })
        source1.write('main-1')
        source1.end()

        const html1 = await collect(
          createNodeInlinedDataStream(
            source1,
            undefined,
            null,
            externalBrowserRuntime,
            Promise.resolve([
              Buffer.from('~0:["part1",'),
              Buffer.from('"part2"]'),
            ])
          ) as Readable
        )
        const payloads1 = decodePayloads(
          html1,
          externalBrowserRuntime
        ) as Array<[number, ...any[]]>
        expect(payloads1).toEqual([
          [0],
          [4],
          [1, 'main-1'],
          [4, 1, '~0:["part1","part2"]'],
          [4, 0],
        ])

        const source2 = new PassThrough({ objectMode: true })
        source2.write('main-2')
        source2.end()

        const html2 = await collect(
          createNodeInlinedDataStream(
            source2,
            undefined,
            null,
            externalBrowserRuntime,
            Promise.resolve('shell' as const)
          ) as Readable
        )
        const payloads2 = decodePayloads(
          html2,
          externalBrowserRuntime
        ) as Array<[number, ...any[]]>
        expect(payloads2).toEqual([[0], [4], [1, 'main-2'], [4, 2]])
      })

      it('isolates binary chunks when coalescing mixed UTF-8 and binary Promise<Uint8Array[]> runtime prefetch chunks', async () => {
        const source = new PassThrough({ objectMode: true })
        source.write('main-mixed')
        source.end()

        const binary = new Uint8Array([0xff, 0x00, 0xfe, 0x80])
        const html = await collect(
          createNodeInlinedDataStream(
            source,
            undefined,
            null,
            externalBrowserRuntime,
            Promise.resolve([
              Buffer.from('~0:["prefix",'),
              Buffer.from('"utf8-run"]\n'),
              binary,
              Buffer.from('1:["suffix"]\n'),
            ])
          ) as Readable
        )

        const payloads = decodePayloads(html, externalBrowserRuntime) as Array<
          [number, ...any[]]
        >
        expect(payloads).toEqual([
          [0],
          [4],
          [1, 'main-mixed'],
          [4, 1, '~0:["prefix","utf8-run"]\n'],
          [4, 3, Buffer.from(binary).toString('base64')],
          [4, 1, '1:["suffix"]\n'],
          [4, 0],
        ])
      })

      it('cancels deferred runtime prefetch if the output stream is destroyed early', async () => {
        const source = new PassThrough({ objectMode: true })
        let cancelled = false
        let resolvePrefetch!: (value: null) => void
        const prefetchPromise = new Promise<null>((resolve) => {
          resolvePrefetch = resolve
        })

        const out = createNodeInlinedDataStream(
          source,
          undefined,
          null,
          externalBrowserRuntime,
          {
            promise: prefetchPromise,
            cancel: () => {
              cancelled = true
              resolvePrefetch(null)
            },
          }
        ) as Readable

        source.write('partial')
        out.destroy()
        source.end()

        await new Promise((resolve) => setImmediate(resolve))
        expect(cancelled).toBe(true)
      })

      it('does not trigger unhandledRejection when a Promise runtime prefetch rejects before main Flight EOF', async () => {
        const source = new PassThrough({ objectMode: true })
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason)
        }
        process.on('unhandledRejection', onUnhandled)

        try {
          const out = createNodeInlinedDataStream(
            source,
            undefined,
            null,
            externalBrowserRuntime,
            Promise.reject(new Error('early runtime prefetch rejection'))
          ) as Readable

          // Keep main stream open across a timer turn so any unhandled
          // rejection would surface before main EOF.
          source.write('main-before-eof')
          await new Promise((resolve) => setTimeout(resolve, 10))
          source.end()

          const html = await collect(out)
          const payloads = decodePayloads(
            html,
            externalBrowserRuntime
          ) as Array<[number, ...any[]]>
          expect(unhandled).toEqual([])
          expect(payloads[0]).toEqual([0])
          expect(payloads[1]).toEqual([4])
          expect(payloads).toContainEqual([1, 'main-before-eof'])
          expect(payloads).toContainEqual([4, 0])
        } finally {
          process.removeListener('unhandledRejection', onUnhandled)
        }
      })

      it('flushes resolved runtime prefetch while the main Flight stream is still open', async () => {
        const source = new PassThrough({ objectMode: true })
        const out = createNodeInlinedDataStream(
          source,
          undefined,
          null,
          externalBrowserRuntime,
          Promise.resolve([Buffer.from('~0:["prefetch-early"]')])
        ) as Readable

        const receivedChunks: Buffer[] = []
        out.on('data', (chunk: Buffer) => {
          receivedChunks.push(chunk)
        })

        source.write('main-shell')
        // Wait for the runtime prefetch to flush while `source` remains open.
        await new Promise((resolve) => setTimeout(resolve, 20))
        const earlyPayloads = decodePayloads(
          Buffer.concat(receivedChunks),
          externalBrowserRuntime
        ) as Array<[number, ...any[]]>
        expect(earlyPayloads).toContainEqual([4, 1, '~0:["prefetch-early"]'])
        expect(earlyPayloads).toContainEqual([4, 0])

        source.write('main-late-dynamic')
        source.end()
        await new Promise<void>((resolve, reject) => {
          out.once('end', resolve)
          out.once('error', reject)
        })

        const finalPayloads = decodePayloads(
          Buffer.concat(receivedChunks),
          externalBrowserRuntime
        ) as Array<[number, ...any[]]>
        expect(finalPayloads).toContainEqual([1, 'main-late-dynamic'])
      })
    }
  )

  it.each([0, 8192, 128 * 1024])(
    'preserves the complete script bytes for a batch with a %i-character fragment',
    async (length) => {
      const source = new PassThrough({ objectMode: true })
      const text = 'a'.repeat(length)
      for (const chunk of [
        '<head>&\n"',
        text,
        Buffer.from([0xc3]),
        Buffer.from([0xa9]),
        '\\tail😀',
        '',
      ]) {
        source.write(chunk)
      }
      source.end()

      const html = await collect(
        createNodeInlinedDataStream(source, 'a"é', '<&>') as Readable
      )
      const start = '<script nonce="a&quot;é">'
      expect(html).toEqual(
        Buffer.from(
          `${start}(self.__next_f=self.__next_f||[]).push([0]);self.__next_f.push([2,"\\u003c\\u0026\\u003e"])</script>` +
            `${start}self.__next_f.push([1,"\\u003chead\\u003e\\u0026\\n\\"${text}é\\\\tail😀"])</script>`
        )
      )
    }
  )

  it.each([0, 8192, 128 * 1024])(
    'preserves template payloads for a batch with a %i-character fragment',
    async (length) => {
      const source = new PassThrough({ objectMode: true })
      const text = 'a'.repeat(length)
      for (const chunk of [
        '<head>&\n"',
        text,
        Buffer.from([0xc3]),
        Buffer.from([0xa9]),
        '\\tail😀',
        '',
      ]) {
        source.write(chunk)
      }
      source.end()

      const html = await collect(
        createNodeInlinedDataStream(source, 'a"é', '<&>', true) as Readable
      )
      expect(decodePayloads(html, true)).toEqual([
        [0],
        [2, '<&>'],
        [1, `<head>&\n"${text}é\\tail😀`],
      ])
    }
  )

  describe.each([false, true])(
    'byte-for-byte parity & security (externalBrowserRuntime: %s)',
    (externalBrowserRuntime) => {
      function referenceEscape(text: string): string {
        const escaped = htmlEscapeJsonString(JSON.stringify(text).slice(1, -1))
        return externalBrowserRuntime
          ? htmlEscapeAttributeString(escaped)
          : escaped
      }

      it('matches JSON+HTML escaping across all valid BMP code points and 4-byte emoji', async () => {
        let allBmp = ''
        for (let cp = 0; cp <= 0xffff; cp++) {
          if (cp >= 0xd800 && cp <= 0xdfff) continue
          allBmp += String.fromCharCode(cp)
        }
        allBmp += '😀🚀🇺🇸'

        const source = new PassThrough()
        source.end(Buffer.from(allBmp, 'utf8'))

        const html = await collect(
          createNodeInlinedDataStream(
            source,
            undefined,
            null,
            externalBrowserRuntime
          ) as Readable
        )

        const expectedPayload = referenceEscape(allBmp)
        const expected = externalBrowserRuntime
          ? `<template data-next-flight="[0]"></template><template data-next-flight="[1,&quot;${expectedPayload}&quot;]"></template>`
          : `<script>(self.__next_f=self.__next_f||[]).push([0])</script><script>self.__next_f.push([1,"${expectedPayload}"])</script>`
        expect(html.toString('utf8')).toBe(expected)
      })

      it('falls back to base64 on UTF-8 surrogate bytes and preserves lone JS surrogates in string chunks', async () => {
        const surrogateBytes = Buffer.from([0xed, 0xa0, 0x80])
        const binSource = new PassThrough()
        binSource.end(surrogateBytes)
        const binHtml = await collect(
          createNodeInlinedDataStream(
            binSource,
            undefined,
            null,
            externalBrowserRuntime
          ) as Readable
        )
        expect(decodePayloads(binHtml, externalBrowserRuntime)).toEqual([
          [0],
          [3, surrogateBytes.toString('base64')],
        ])

        const strSource = new PassThrough({ objectMode: true })
        strSource.write('a\ud800x\udfffb')
        strSource.end()
        const strHtml = await collect(
          createNodeInlinedDataStream(
            strSource,
            undefined,
            null,
            externalBrowserRuntime
          ) as Readable
        )
        const strText = strHtml.toString('utf8')
        expect(strText).toContain('a\\ud800x\\udfffb')
      })

      it('escapes split U+2028/U+2029 across chunk, empty-string, and buffer-growth boundaries without corrupting near-miss 0xE2 sequences', async () => {
        const cases: Array<Array<string | Buffer>> = [
          [Buffer.from([0xe2]), Buffer.from([0x80, 0xa8])],
          [Buffer.from([0xe2, 0x80]), Buffer.from([0xa9])],
          [Buffer.from([0xe2]), Buffer.from([0x80]), Buffer.from([0xa8])],
          [Buffer.from([0xe2]), '', Buffer.from([0x80, 0xa8])],
          // Near-miss U+2027 (E2 80 A7) and U+202A (E2 80 AA) must stay literal UTF-8.
          [Buffer.from('\u2027\u2028\u2029\u202a', 'utf8')],
        ]

        for (const chunks of cases) {
          const source = new PassThrough({ objectMode: true })
          for (const c of chunks) source.write(c)
          source.end()
          const html = await collect(
            createNodeInlinedDataStream(
              source,
              undefined,
              null,
              externalBrowserRuntime
            ) as Readable
          )
          const rawStr = Buffer.concat(
            chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))
          ).toString('utf8')
          expect(html.toString('utf8')).toContain(referenceEscape(rawStr))
          expect(html.toString('utf8')).not.toContain('\u2028')
          expect(html.toString('utf8')).not.toContain('\u2029')
        }

        // Force U+2028 right across optimistic buffer-growth boundaries.
        for (const pad of [150, 200, 201, 202, 203, 204, 205]) {
          const payload = '<'.repeat(pad) + '\u2028\u2029' + 'x'.repeat(16)
          const source = new PassThrough()
          source.end(Buffer.from(payload, 'utf8'))
          const html = await collect(
            createNodeInlinedDataStream(
              source,
              undefined,
              null,
              externalBrowserRuntime
            ) as Readable
          )
          expect(html.toString('utf8')).toContain(referenceEscape(payload))
        }
      })

      it('handles pathological 6x/7x expansion, shrinks oversized tail slack, isolates non-zero byteOffset views, and never aliases yielded chunks', async () => {
        const dense = externalBrowserRuntime
          ? '"'.repeat(40000)
          : '\u0000'.repeat(40000)
        const denseSource = new PassThrough()
        denseSource.end(Buffer.from(dense, 'utf8'))
        const denseChunks: Buffer[] = []
        const denseStream = createNodeInlinedDataStream(
          denseSource,
          undefined,
          null,
          externalBrowserRuntime
        ) as Readable
        await new Promise<void>((resolve, reject) => {
          denseStream.on('data', (c: Buffer) => denseChunks.push(c))
          denseStream.on('end', resolve)
          denseStream.on('error', reject)
        })
        const denseHtml = Buffer.concat(denseChunks)
        expect(denseHtml.toString('utf8')).toContain(referenceEscape(dense))
        // Verify shrink-copy trimmed oversized backing buffer on the expanded payload chunk.
        const payloadChunk = denseChunks.find((c) => c.byteLength > 100000)
        expect(payloadChunk).toBeDefined()
        expect(payloadChunk!.buffer.byteLength - payloadChunk!.byteLength).toBe(
          0
        )

        // Non-zero byteOffset subarray padded with XSS payload outside bounds must not leak.
        const outer = Buffer.from(
          '</script><img onerror=1>SAFE_BODY</script><img onerror=2>',
          'utf8'
        )
        const inner = new Uint8Array(
          outer.buffer,
          outer.byteOffset + '</script><img onerror=1>'.length,
          'SAFE_BODY'.length
        )
        const viewSource = new PassThrough({ objectMode: true })
        viewSource.write(inner)
        viewSource.end()
        const viewHtml = await collect(
          createNodeInlinedDataStream(
            viewSource,
            undefined,
            null,
            externalBrowserRuntime
          ) as Readable
        )
        expect(viewHtml.toString('utf8')).toContain('SAFE_BODY')
        expect(viewHtml.toString('utf8')).not.toContain('onerror')

        // Retain 32 separately flushed chunks and verify zero cross-chunk buffer aliasing.
        const multiSource = new PassThrough({ objectMode: true })
        const outStream = createNodeInlinedDataStream(
          multiSource,
          undefined,
          null,
          externalBrowserRuntime
        ) as Readable
        const retained: Buffer[] = []
        outStream.on('data', (chunk: Buffer) => retained.push(chunk))
        await once(outStream, 'data')
        for (let i = 0; i < 32; i++) {
          const next = once(outStream, 'data')
          multiSource.write(Buffer.from(`chunk-marker-${i}-payload`, 'utf8'))
          await next
        }
        const ended = once(outStream, 'end')
        multiSource.end()
        await ended
        for (let i = 0; i < 32; i++) {
          expect(retained[i + 1].toString('utf8')).toContain(
            `chunk-marker-${i}-payload`
          )
        }
      })
    }
  )
})

describe('Node HTML streaming pipelines', () => {
  it('fuses continueFizzStream with deploymentId, ICON_MARK, async metadata, string Flight chunks, and deferred closing tags', async () => {
    const renderStream = new PassThrough()
    const flightStream = new PassThrough({ objectMode: true })
    renderStream.write(
      Buffer.from(
        '<!DOCTYPE html><html><head><meta name="«nxt-icon»"/></head><body><div id="a">'
      )
    )
    renderStream.write(Buffer.from('hello</div></body></html>'))
    renderStream.end()

    flightStream.write('<script>self.__next_f.push([1,"flight-str"])</script>')
    flightStream.end()

    let insertedHtml = false
    const out = await continueFizzStream(renderStream, {
      inlinedDataStream: flightStream,
      waitForAllReady: false,
      deploymentId: 'dpl_123',
      getServerInsertedHTML: async () => {
        if (insertedHtml) return ''
        insertedHtml = true
        return '<style>.x{}</style>'
      },
      getServerInsertedMetadata: async () => '<script>/*meta*/</script>',
    })

    const html = (await collect(out)).toString('utf8')
    expect(html).toContain('<html data-dpl-id="dpl_123">')
    expect(html).toContain('<style>.x{}</style></head>')
    expect(html).not.toContain('«nxt-icon»')
    expect(html).toContain(
      '<script>self.__next_f.push([1,"flight-str"])</script>'
    )
    expect(html.endsWith('</body></html>')).toBe(true)
    expect(html.indexOf('flight-str')).toBeLessThan(
      html.lastIndexOf('</body></html>')
    )
  })

  it('replaces ICON_MARK outside <head> via async getServerInsertedMetadata and preserves chunk order', async () => {
    const renderStream = new PassThrough()
    const flightStream = new PassThrough()
    renderStream.write(
      Buffer.from(
        '<html><head></head><body><meta name="«nxt-icon»"><div>body</div></body></html>'
      )
    )
    renderStream.end()
    flightStream.end(Buffer.from('<script>/*f*/</script>'))

    const out = await continueFizzStream(renderStream, {
      inlinedDataStream: flightStream,
      waitForAllReady: false,
      deploymentId: undefined,
      getServerInsertedHTML: async () => '',
      getServerInsertedMetadata: async () => {
        await new Promise((r) => setTimeout(r, 5))
        return '<script>/*icon-hoist*/</script>'
      },
    })

    const html = (await collect(out)).toString('utf8')
    expect(html).toContain(
      '<body><script>/*icon-hoist*/</script><div>body</div>'
    )
    expect(html).toContain('<script>/*f*/</script></body></html>')
  })

  it.each([true, false])(
    'preserves continueDynamicHTMLResumeNode output for delayDataUntilFirstHtmlChunk=%s with string Flight chunks',
    async (delayDataUntilFirstHtmlChunk) => {
      const renderStream = new PassThrough()
      const flightStream = new PassThrough({ objectMode: true })
      renderStream.write(
        Buffer.from(
          '<html><head></head><body><meta name="«nxt-icon»"/>resumed</body></html>'
        )
      )
      renderStream.end()
      flightStream.write('<script>/*resume-flight*/</script>')
      flightStream.end()

      const out = (await continueDynamicHTMLResumeNode(renderStream, {
        delayDataUntilFirstHtmlChunk,
        inlinedDataStream: flightStream,
        deploymentId: 'dpl_resume',
        getServerInsertedHTML: async () => '<link rel="preload">',
        getServerInsertedMetadata: async () =>
          '<script>/*resume-meta*/</script>',
      })) as Readable

      const html = (await collect(out)).toString('utf8')
      expect(html).toContain('<html data-dpl-id="dpl_resume">')
      expect(html).toContain('<link rel="preload"></head>')
      expect(html).toContain('<script>/*resume-meta*/</script>resumed')
      expect(html).toContain('<script>/*resume-flight*/</script>')
      expect(html.endsWith('</body></html>')).toBe(true)
    }
  )

  it('propagates premature close error from flight stream in continueFizzStream', async () => {
    const renderStream = new PassThrough()
    const flightStream = new PassThrough()
    renderStream.end(Buffer.from('<html><head></head><body>hi</body></html>'))
    // Destroy flightStream without ending it to trigger premature close.
    flightStream.destroy()

    const out = await continueFizzStream(renderStream, {
      inlinedDataStream: flightStream,
      waitForAllReady: false,
      deploymentId: undefined,
      getServerInsertedHTML: async () => '',
      getServerInsertedMetadata: async () => '',
    })

    await expect(collect(out)).rejects.toThrow(/Premature close/)
  })

  it('propagates early-disconnect cancellation of inline runtime prefetch through chainStreams, continueFizzStream, and continueDynamicHTMLResumeNode', async () => {
    const makeTrackedInlinedStream = () => {
      let cancelled = false
      const flightSource = new PassThrough({ objectMode: true })
      const inlined = createNodeInlinedDataStream(
        flightSource,
        undefined,
        null,
        false,
        {
          promise: new Promise<null>(() => {}),
          cancel: () => {
            cancelled = true
          },
        }
      ) as Readable
      return {
        flightSource,
        inlined,
        isCancelled: () => cancelled,
      }
    }

    // 1. chainStreams (including when destroyed before the second stream starts piping).
    {
      const bootstrap = new PassThrough()
      const { flightSource, inlined, isCancelled } = makeTrackedInlinedStream()
      const chained = chainStreams(bootstrap, inlined) as Readable
      chained.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(isCancelled()).toBe(true)
      bootstrap.destroy()
      flightSource.destroy()
    }

    // 2. continueFizzStream fused path (validateRootLayout: false).
    {
      const renderStream = new PassThrough()
      const { flightSource, inlined, isCancelled } = makeTrackedInlinedStream()
      const wrapped = chainStreams(
        Readable.from([Buffer.from('<script>/*boot*/</script>')]),
        inlined
      )
      const out = await continueFizzStream(renderStream, {
        inlinedDataStream: wrapped,
        waitForAllReady: false,
        deploymentId: undefined,
        getServerInsertedHTML: async () => '',
        getServerInsertedMetadata: async () => '',
        validateRootLayout: false,
      })
      out.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(isCancelled()).toBe(true)
      renderStream.destroy()
      flightSource.destroy()
    }

    // 3. continueFizzStream fallback path (validateRootLayout: true).
    {
      const renderStream = new PassThrough()
      const { flightSource, inlined, isCancelled } = makeTrackedInlinedStream()
      const out = await continueFizzStream(renderStream, {
        inlinedDataStream: inlined,
        waitForAllReady: false,
        deploymentId: undefined,
        getServerInsertedHTML: async () => '',
        getServerInsertedMetadata: async () => '',
        validateRootLayout: true,
      })
      out.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(isCancelled()).toBe(true)
      renderStream.destroy()
      flightSource.destroy()
    }

    // 4. continueDynamicHTMLResumeNode (both delayDataUntilFirstHtmlChunk modes).
    for (const delayDataUntilFirstHtmlChunk of [true, false]) {
      const renderStream = new PassThrough()
      const { flightSource, inlined, isCancelled } = makeTrackedInlinedStream()
      const wrapped = chainStreams(
        Readable.from([Buffer.from('<script>/*boot*/</script>')]),
        inlined
      )
      const out = (await continueDynamicHTMLResumeNode(renderStream, {
        delayDataUntilFirstHtmlChunk,
        inlinedDataStream: wrapped,
        deploymentId: undefined,
        getServerInsertedHTML: async () => '',
        getServerInsertedMetadata: async () => '',
      })) as Readable
      out.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(isCancelled()).toBe(true)
      renderStream.destroy()
      flightSource.destroy()
    }
  })

  it('destroys the Flight input stream and releases ReplayableNodeStream subscribers when inline output is cancelled', async () => {
    // 1. Direct cancellation on createNodeInlinedDataStream without runtimePrefetch.
    {
      const flightOrigin = new PassThrough()
      const reactServerResult = new ReactServerResult(flightOrigin)
      const consumed = reactServerResult.consume() as Readable
      const inlined = createNodeInlinedDataStream(
        consumed,
        undefined,
        null,
        false
      ) as Readable

      flightOrigin.write(Buffer.alloc(1024, 0x61))
      await new Promise((resolve) => setImmediate(resolve))

      inlined.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(consumed.destroyed).toBe(true)

      // Subsequent chunks pushed by the Flight producer must not be retained
      // in the cancelled replay subscriber.
      for (let i = 0; i < 20; i++) {
        flightOrigin.write(Buffer.alloc(64 * 1024, 0x62))
      }
      flightOrigin.end()
      await new Promise((resolve) => setImmediate(resolve))
      expect(consumed.readableLength).toBe(0)
    }

    // 2. Cancellation propagated through continueFizzStream + chainStreams.
    {
      const flightOrigin = new PassThrough()
      const reactServerResult = new ReactServerResult(flightOrigin)
      const consumed = reactServerResult.consume() as Readable
      const inlined = createNodeInlinedDataStream(
        consumed,
        undefined,
        null,
        false
      ) as Readable
      const wrapped = chainStreams(
        Readable.from([Buffer.from('<script>/*boot*/</script>')]),
        inlined
      )
      const renderStream = new PassThrough()
      const out = await continueFizzStream(renderStream, {
        inlinedDataStream: wrapped,
        waitForAllReady: false,
        deploymentId: undefined,
        getServerInsertedHTML: async () => '',
        getServerInsertedMetadata: async () => '',
        validateRootLayout: false,
      })

      flightOrigin.write(Buffer.alloc(1024, 0x61))
      await new Promise((resolve) => setImmediate(resolve))

      out.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(consumed.destroyed).toBe(true)

      for (let i = 0; i < 20; i++) {
        flightOrigin.write(Buffer.alloc(64 * 1024, 0x62))
      }
      flightOrigin.end()
      renderStream.destroy()
      await new Promise((resolve) => setImmediate(resolve))
      expect(consumed.readableLength).toBe(0)
    }
  })
})
