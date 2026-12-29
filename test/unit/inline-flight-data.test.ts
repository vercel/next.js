import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { load } from 'cheerio'
import { createNodeInlinedDataStream } from 'next/dist/server/app-render/stream-ops.node'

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
})
