import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { load } from 'cheerio'
import {
  continueDynamicHTMLResumeNode,
  continueFizzStream,
  createNodeInlinedDataStream,
} from 'next/dist/server/app-render/stream-ops.node'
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
})
