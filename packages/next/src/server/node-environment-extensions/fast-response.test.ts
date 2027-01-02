/* eslint-env jest */
/**
 * @jest-environment node
 */
import type { IncomingMessage } from 'node:http'
import './fast-response.external'

describe('FastResponse', () => {
  it('snapshots Response.json init statusText and headers before calling toJSON()', async () => {
    const mutable = {
      status: 201,
      statusText: 'Before',
      headers: { 'x-state': 'before' },
    }
    const res = Response.json(
      {
        toJSON() {
          mutable.status = 418
          mutable.statusText = 'After'
          mutable.headers['x-state'] = 'after'
          return { ok: true }
        },
      },
      mutable
    )

    expect(res.status).toBe(201)
    expect(res.statusText).toBe('Before')
    expect(res.headers.get('x-state')).toBe('before')
    expect(await res.json()).toEqual({ ok: true })
  })

  it('evaluates non-enumerable ResponseInit getters only once in new Response and Response.json', () => {
    let jsonReads = 0
    const jsonInit = {}
    Object.defineProperty(jsonInit, 'status', {
      enumerable: false,
      get() {
        return ++jsonReads === 1 ? 201 : 202
      },
    })
    const jsonRes = Response.json({ ok: true }, jsonInit)
    expect(jsonRes.status).toBe(201)
    expect(jsonReads).toBe(1)

    let ctorReads = 0
    const ctorInit = {}
    Object.defineProperty(ctorInit, 'status', {
      enumerable: false,
      get() {
        return ++ctorReads === 1 ? 201 : 202
      },
    })
    const ctorRes = new Response('ok', ctorInit)
    expect(ctorRes.status).toBe(201)
    expect(ctorReads).toBe(1)
  })

  it('tracks external ReadableStream consumption and locking in lazy Response state', async () => {
    // Locked but unread stream: bodyUsed is false, clone()/text() reject while locked,
    // and releasing the lock without reading keeps it consumable.
    const lockStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('still-readable'))
        controller.close()
      },
    })
    const lockRes = new Response(lockStream)
    const lockReader = lockStream.getReader()
    expect(lockRes.bodyUsed).toBe(false)
    expect(lockRes.body).toBe(lockStream)
    expect(() => lockRes.clone()).toThrow(TypeError)
    await expect(lockRes.text()).rejects.toThrow(TypeError)
    // Inspecting a Response with a temporarily locked unread stream must not
    // materialize or consume the body.
    const util = require('node:util') as typeof import('node:util')
    const inspected = util.inspect(lockRes)
    expect(inspected).toContain('Response')
    expect(inspected).toContain('locked: true')
    expect(inspected).toContain('bodyUsed: false')
    expect(lockRes.bodyUsed).toBe(false)
    lockReader.releaseLock()
    expect(lockRes.bodyUsed).toBe(false)
    expect(await lockRes.clone().text()).toBe('still-readable')
    expect(await lockRes.text()).toBe('still-readable')

    // Externally read and released stream: bodyUsed must be true, clone()/text() fail,
    // and accessing .body returns the original disturbed stream without throwing.
    const disturbedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'))
        controller.enqueue(new TextEncoder().encode('chunk-2'))
        controller.close()
      },
    })
    const disturbedRes = new Response(disturbedStream)
    const reader = disturbedStream.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe('chunk-1')
    reader.releaseLock()

    expect(disturbedRes.bodyUsed).toBe(true)
    expect(disturbedRes.body).toBe(disturbedStream)
    expect(() => disturbedRes.clone()).toThrow(TypeError)
    await expect(disturbedRes.text()).rejects.toThrow(TypeError)
    expect(disturbedRes.bodyUsed).toBe(true)
  })

  it('forwards Request.prototype getters (including duplex, isReloadNavigation, isHistoryNavigation) on lazy requests', () => {
    const { createLazyNodeNextRequest } =
      require('../web/spec-extension/request') as typeof import('../web/spec-extension/request')
    const lazyReq = createLazyNodeNextRequest(
      {
        method: 'GET',
        headers: { host: 'example.com' },
      } as unknown as import('node:http').IncomingMessage,
      null,
      'https://example.com/api',
      () => new AbortController().signal
    )

    for (const key of [
      'duplex',
      'isReloadNavigation',
      'isHistoryNavigation',
    ] as const) {
      const getter = Object.getOwnPropertyDescriptor(
        Request.prototype,
        key
      )?.get
      if (getter) {
        expect(() => getter.call(lazyReq)).not.toThrow()
      }
    }

    const signalBefore = lazyReq.signal
    const protoSignalGet = Object.getOwnPropertyDescriptor(
      Request.prototype,
      'signal'
    )!.get!
    expect(protoSignalGet.call(lazyReq)).toBe(signalBefore)
    lazyReq.clone()
    expect(lazyReq.signal).toBe(signalBefore)
    expect(protoSignalGet.call(lazyReq)).toBe(signalBefore)
  })

  it('syncs post-materialization header mutations before formData() and blob()', async () => {
    const formRes = new Response('a=b')
    const formHeaders = formRes.headers
    formRes.clone()
    formHeaders.set('content-type', 'application/x-www-form-urlencoded')
    const fd = await formRes.formData()
    expect(fd.get('a')).toBe('b')

    const blobRes = new Response('hello')
    const blobHeaders = blobRes.headers
    blobRes.clone()
    blobHeaders.set('content-type', 'text/csv')
    const blob = await blobRes.blob()
    expect(blob.type).toBe('text/csv')

    // Mutations while blob() / formData() are pending must stay live on native.headers
    const pendingRes = new Response('hello')
    const pendingHeaders = pendingRes.headers
    const pendingBlob = pendingRes.blob()
    pendingHeaders.set('content-type', 'text/csv')
    expect((await pendingBlob).type).toBe('text/csv')

    // Deleting content-type while blob() is pending clears the Blob MIME type
    const delRes = new Response('hello')
    const delHeaders = delRes.headers
    const delBlob = delRes.blob()
    delHeaders.delete('content-type')
    expect((await delBlob).type).toBe('')

    // Direct Headers.prototype.set calls and frozen retained Headers also mirror live
    const frozenRes = new Response('hello')
    const frozenHeaders = Object.freeze(frozenRes.headers)
    const frozenBlob = frozenRes.blob()
    Headers.prototype.set.call(frozenHeaders, 'content-type', 'text/csv')
    expect((await frozenBlob).type).toBe('text/csv')

    // Async ReadableStream body mutated while blob() is pending
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const asyncStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    const streamRes = new Response(asyncStream)
    const streamHeaders = streamRes.headers
    const streamBlob = streamRes.blob()
    streamHeaders.set('content-type', 'text/csv')
    streamController.enqueue(new TextEncoder().encode('a,b'))
    streamController.close()
    expect((await streamBlob).type).toBe('text/csv')

    // Pending formData() mutation and single toString() evaluation on linked Headers
    const pendingFormRes = new Response('a=b')
    const pendingFormHeaders = pendingFormRes.headers
    const pendingFd = pendingFormRes.formData()
    let toStringCalls = 0
    pendingFormHeaders.set('content-type', {
      toString() {
        return ++toStringCalls === 1
          ? 'application/x-www-form-urlencoded'
          : 'text/plain'
      },
    } as unknown as string)
    expect(toStringCalls).toBe(1)
    expect((await pendingFd).get('a')).toBe('b')

    // NextResponse pending blob() mutation
    const { NextResponse } =
      require('../web/spec-extension/response') as typeof import('../web/spec-extension/response')
    const pendingNextRes = new NextResponse('hello')
    const pendingNextHeaders = pendingNextRes.headers
    const pendingNextBlob = pendingNextRes.blob()
    pendingNextHeaders.set('content-type', 'text/csv')
    expect((await pendingNextBlob).type).toBe('text/csv')
  })

  it('excludes iterable and symbol-keyed header objects from the record fast path', async () => {
    const http = require('node:http') as typeof import('node:http')
    const { NodeNextRequest, NodeNextResponse } =
      require('../base-http/node') as typeof import('../base-http/node')
    const { sendResponse } =
      require('../send-response') as typeof import('../send-response')

    const makeIterableHeaders = () => ({
      *[Symbol.iterator]() {
        yield ['x-iterable', 'present'] as [string, string]
      },
    })

    // Getter-based Symbol.iterator must only be evaluated once via native path
    let iterReads = 0
    const getterIterableHeaders = {}
    Object.defineProperty(getterIterableHeaders, Symbol.iterator, {
      enumerable: false,
      get() {
        iterReads++
        return function* () {
          yield ['x-getter-iter', 'once']
        }
      },
    })
    const getterRes = new Response('ok', {
      headers: getterIterableHeaders as unknown as HeadersInit,
    })
    expect(iterReads).toBe(1)
    expect(getterRes.headers.get('x-getter-iter')).toBe('once')

    // Non-iterator symbol keys must still throw TypeError like native Headers
    let symErr: unknown
    try {
      new Response('ok', {
        headers: {
          [Symbol('invalid')]: 'nope',
        } as unknown as HeadersInit,
      })
    } catch (err) {
      symErr = err
    }
    expect((symErr as Error | undefined)?.name).toBe('TypeError')

    // Verify sendResponse delivers iterable-provided headers without reading res.headers first
    const server = http.createServer(async (req, res) => {
      const response =
        req.url === '/json'
          ? Response.json(
              { ok: true },
              { headers: makeIterableHeaders() as unknown as HeadersInit }
            )
          : new Response('hello', {
              headers: makeIterableHeaders() as unknown as HeadersInit,
            })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })
    await new Promise<void>((resolve) => server.listen(0, resolve))
    try {
      const addr = server.address() as import('node:net').AddressInfo
      const baseUrl = `http://127.0.0.1:${addr.port}`

      const textRes = await fetch(`${baseUrl}/text`)
      expect(textRes.headers.get('x-iterable')).toBe('present')
      expect(await textRes.text()).toBe('hello')

      const jsonRes = await fetch(`${baseUrl}/json`)
      expect(jsonRes.headers.get('x-iterable')).toBe('present')
      expect(await jsonRes.json()).toEqual({ ok: true })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('preserves Response.prototype interoperability for fast NextResponse and FastResponse instances', async () => {
    const { NextResponse } =
      require('../web/spec-extension/response') as typeof import('../web/spec-extension/response')

    const nativeResponseProto = Object.getPrototypeOf(Response.prototype)

    for (const proto of [Response.prototype, nativeResponseProto]) {
      const jsonRes = NextResponse.json(
        { ok: true },
        { status: 201, statusText: 'Created', headers: { 'x-test': '1' } }
      )
      expect(
        Object.getOwnPropertyDescriptor(proto, 'status')!.get!.call(jsonRes)
      ).toBe(201)
      expect(
        Object.getOwnPropertyDescriptor(proto, 'statusText')!.get!.call(jsonRes)
      ).toBe('Created')
      expect(
        Object.getOwnPropertyDescriptor(proto, 'ok')!.get!.call(jsonRes)
      ).toBe(true)
      expect(
        Object.getOwnPropertyDescriptor(proto, 'bodyUsed')!.get!.call(jsonRes)
      ).toBe(false)
      const h = Object.getOwnPropertyDescriptor(proto, 'headers')!.get!.call(
        jsonRes
      )
      expect(h).toBe(jsonRes.headers)
      expect(h.get('x-test')).toBe('1')

      const cloned = proto.clone.call(jsonRes)
      expect(await proto.text.call(jsonRes)).toBe('{"ok":true}')
      expect(await proto.json.call(cloned)).toEqual({ ok: true })
      expect(
        Object.getOwnPropertyDescriptor(proto, 'bodyUsed')!.get!.call(jsonRes)
      ).toBe(true)

      const formRes = new NextResponse('a=b')
      const formHeaders = formRes.headers
      proto.clone.call(formRes)
      formHeaders.set('content-type', 'application/x-www-form-urlencoded')
      const fd = await proto.formData.call(formRes)
      expect(fd.get('a')).toBe('b')

      // Direct NativeResponse.prototype calls on FastResponse also work
      const fastRes = Response.json({ fast: true }, { status: 202 })
      expect(
        Object.getOwnPropertyDescriptor(proto, 'status')!.get!.call(fastRes)
      ).toBe(202)
      expect(await proto.text.call(fastRes)).toBe('{"fast":true}')

      // Invalid receivers still reject/throw with TypeError
      let getterErr: unknown
      try {
        Object.getOwnPropertyDescriptor(proto, 'status')!.get!.call({})
      } catch (err) {
        getterErr = err
      }
      expect((getterErr as Error | undefined)?.name).toBe('TypeError')
      let methodErr: unknown
      try {
        await proto.text.call({})
      } catch (err) {
        methodErr = err
      }
      expect((methodErr as Error | undefined)?.name).toBe('TypeError')
    }
  })

  it('does not advertise bytes() on FastResponse, FastNextResponse, or lazy NextRequest when the native runtime lacks it', async () => {
    const NATIVE_RESPONSE_KEY = Symbol.for('next.nativeResponse')
    const globalObj = globalThis as typeof globalThis & {
      [NATIVE_RESPONSE_KEY]?: typeof Response
    }
    const NativeResponse = globalObj[NATIVE_RESPONSE_KEY]!
    const origResponse = globalThis.Response
    const origRequest = globalThis.Request
    const origFetch = globalThis.fetch
    const origNativeResponseKey = globalObj[NATIVE_RESPONSE_KEY]
    const nativeReqProto = Request.prototype
    const origResBytesEntries: Array<{
      proto: Record<string, unknown>
      desc: PropertyDescriptor
    }> = []
    for (
      let p = NativeResponse.prototype as unknown as Record<
        string,
        unknown
      > | null;
      p && p !== (Object.prototype as unknown as Record<string, unknown>);
      p = Object.getPrototypeOf(p)
    ) {
      const desc = Object.getOwnPropertyDescriptor(p, 'bytes')
      if (desc) {
        origResBytesEntries.push({ proto: p, desc })
      }
    }
    const origReqProtoDescs = Object.getOwnPropertyDescriptors(nativeReqProto)

    try {
      for (const { proto } of origResBytesEntries) {
        delete proto.bytes
      }
      delete (nativeReqProto as unknown as Record<string, unknown>).bytes
      delete globalObj[NATIVE_RESPONSE_KEY]
      globalThis.Response = NativeResponse

      jest.isolateModules(() => {
        void (require('./fast-response.external') as typeof import('./fast-response.external'))
        const { NextResponse } =
          require('../web/spec-extension/response') as typeof import('../web/spec-extension/response')
        const { createLazyNodeNextRequest } =
          require('../web/spec-extension/request') as typeof import('../web/spec-extension/request')

        expect('bytes' in Response.prototype).toBe(false)
        const fastText = new Response('ok')
        const fastJson = Response.json({ ok: true })
        expect('bytes' in fastText).toBe(false)
        expect(typeof fastText.bytes).toBe('undefined')
        expect('bytes' in fastJson).toBe(false)
        expect(typeof fastJson.bytes).toBe('undefined')

        const fastNextJson = NextResponse.json({ ok: true })
        const fastNextText = new NextResponse('ok')
        expect('bytes' in fastNextJson).toBe(false)
        expect(typeof fastNextJson.bytes).toBe('undefined')
        expect('bytes' in fastNextText).toBe(false)
        expect(typeof fastNextText.bytes).toBe('undefined')

        const lazyReq = createLazyNodeNextRequest(
          {
            method: 'GET',
            headers: { host: 'example.com' },
          } as unknown as import('node:http').IncomingMessage,
          null,
          'https://example.com/api',
          () => new AbortController().signal
        )
        expect('bytes' in lazyReq).toBe(false)
        expect(typeof lazyReq.bytes).toBe('undefined')
      })
    } finally {
      for (const { proto, desc } of origResBytesEntries) {
        Object.defineProperty(proto, 'bytes', desc)
      }
      Object.defineProperties(nativeReqProto, origReqProtoDescs)
      globalThis.Response = origResponse
      globalThis.Request = origRequest
      globalThis.fetch = origFetch
      globalObj[NATIVE_RESPONSE_KEY] = origNativeResponseKey
    }
  })

  it('preserves native BodyInit conversion for SharedArrayBuffer-backed, detached, and resizable byte buffers', async () => {
    const NativeResponse = (globalThis as Record<symbol, typeof Response>)[
      Symbol.for('next.nativeResponse')
    ]!

    const expectMatchesNative = async (body: unknown) => {
      let nativeRes: Response | undefined
      let nativeErr: unknown
      try {
        nativeRes = new NativeResponse(body as BodyInit)
      } catch (err) {
        nativeErr = err
      }

      let fastRes: Response | undefined
      let fastErr: unknown
      try {
        fastRes = new Response(body as BodyInit)
      } catch (err) {
        fastErr = err
      }

      if (nativeErr !== undefined) {
        expect(fastErr).toBeDefined()
        expect((fastErr as Error).name).toBe((nativeErr as Error).name)
        expect((fastErr as Error).message).toBe((nativeErr as Error).message)
      } else {
        expect(fastErr).toBeUndefined()
        expect(fastRes!.headers.get('content-type')).toBe(
          nativeRes!.headers.get('content-type')
        )
        expect(await fastRes!.text()).toBe(await nativeRes!.text())
        expect(
          (fastRes as unknown as Record<symbol, (() => unknown) | undefined>)[
            Symbol.for('next.response.fastSend')
          ]?.()
        ).toBeUndefined()
      }
    }

    // SharedArrayBuffer-backed Uint8Array is not a WebIDL BufferSource:
    // Node 20/22 throws TypeError while Node 24+ falls through to USVString
    // ("65,66" + text/plain). Delegating to NativeResponse matches both.
    const sab = new SharedArrayBuffer(2)
    const sabView = new Uint8Array(sab)
    sabView[0] = 65
    sabView[1] = 66
    await expectMatchesNative(sabView)

    // Regular ArrayBuffer-backed Uint8Array still uses fast path and delivers raw bytes ("AB")
    const plainView = new Uint8Array([65, 66])
    const plainRes = new Response(plainView)
    expect(plainRes.headers.get('content-type')).toBeNull()
    expect(await plainRes.text()).toBe('AB')

    // Detached ArrayBuffer and Uint8Array match native behavior
    const ab1 = new ArrayBuffer(2)
    const ab2 = new ArrayBuffer(2)
    const detachedView = new Uint8Array(ab2)
    if (
      typeof (ab1 as ArrayBuffer & { transfer?: () => void }).transfer ===
      'function'
    ) {
      ;(ab1 as ArrayBuffer & { transfer: () => void }).transfer()
      ;(ab2 as ArrayBuffer & { transfer: () => void }).transfer()
      await expectMatchesNative(ab1)
      await expectMatchesNative(detachedView)
    }

    // Out-of-bounds Uint8Array on a shrunk resizable ArrayBuffer matches native behavior
    const rab = new ArrayBuffer(8, { maxByteLength: 16 })
    const oobView = new Uint8Array(rab, 4, 4)
    if (
      typeof (rab as ArrayBuffer & { resize?: (n: number) => void }).resize ===
      'function'
    ) {
      ;(rab as ArrayBuffer & { resize: (n: number) => void }).resize(2)
      await expectMatchesNative(oobView)
    }
  })

  it('bypasses fastSend on own property overrides and Object.create wrappers, releases body after markUsed, and preserves WebIDL enumerability and Headers method names', async () => {
    const { NextResponse } =
      require('../web/spec-extension/response') as typeof import('../web/spec-extension/response')
    const { createLazyNodeNextRequest } =
      require('../web/spec-extension/request') as typeof import('../web/spec-extension/request')
    const FAST_SEND = Symbol.for('next.response.fastSend')
    const NativeResponse = (globalThis as Record<symbol, typeof Response>)[
      Symbol.for('next.nativeResponse')
    ]!

    // Own overrides and Object.create wrappers must not use stale fastSend state
    for (const res of [Response.json({ a: 1 }), NextResponse.json({ a: 1 })]) {
      const wrapped = Object.create(res) as Record<symbol, () => unknown>
      Object.defineProperty(wrapped, 'status', { value: 404 })
      expect(wrapped[FAST_SEND]()).toBeUndefined()

      Object.defineProperty(res, 'status', { value: 418 })
      expect(
        (res as unknown as Record<symbol, () => unknown>)[FAST_SEND]()
      ).toBeUndefined()
    }

    // markUsed on buffered FastResponse keeps bodyUsed true and drained body on materialize
    const bufRes = new Response(new Uint8Array([1, 2, 3, 4]))
    const payload = (
      bufRes as unknown as Record<symbol, () => { markUsed: () => void }>
    )[FAST_SEND]()
    expect(payload).toBeDefined()
    payload.markUsed()
    expect(bufRes.bodyUsed).toBe(true)
    expect(bufRes.body).not.toBeNull()
    expect(bufRes.bodyUsed).toBe(true)
    await expect(bufRes.text()).rejects.toThrow(TypeError)

    // Descriptor enumerability matches NativeResponse.prototype
    expect(
      Object.getOwnPropertyDescriptor(Response.prototype, 'status')?.enumerable
    ).toBe(
      Object.getOwnPropertyDescriptor(NativeResponse.prototype, 'status')
        ?.enumerable
    )
    expect(
      Object.getOwnPropertyDescriptor(Response.prototype, 'text')?.enumerable
    ).toBe(
      Object.getOwnPropertyDescriptor(NativeResponse.prototype, 'text')
        ?.enumerable
    )

    // Patched Headers.prototype methods keep their original names
    expect(Headers.prototype.set.name).toBe('set')
    expect(Headers.prototype.append.name).toBe('append')
    expect(Headers.prototype.delete.name).toBe('delete')
    expect(Headers.prototype.get.name).toBe('get')

    // Headers.prototype.{get,has,set,append,delete,forEach}.call work on lazy NodeHeadersViewProto
    const lazyReq = createLazyNodeNextRequest(
      {
        method: 'GET',
        headers: { host: 'example.com', 'x-a': '1' },
      } as unknown as IncomingMessage,
      null,
      'https://example.com/test',
      () => new AbortController().signal
    )
    expect(Headers.prototype.get.call(lazyReq.headers, 'x-a')).toBe('1')
    expect(Headers.prototype.has.call(lazyReq.headers, 'host')).toBe(true)
    Headers.prototype.set.call(lazyReq.headers, 'x-b', '2')
    expect(lazyReq.headers.get('x-b')).toBe('2')
    let seenParent: Headers | undefined
    Headers.prototype.forEach.call(
      lazyReq.headers,
      (_v: string, _k: string, parent: Headers) => {
        seenParent = parent
      }
    )
    expect(seenParent).toBe(lazyReq.headers)
  })

  it('implements NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS on FastResponse without materializing headers', () => {
    const NO_MW_HEADERS = Symbol.for('next.response.noMiddlewareHeaders')
    const FAST_SEND = Symbol.for('next.response.fastSend')

    const plain = Response.json({ ok: true })
    expect(
      (plain as unknown as Record<symbol, () => boolean>)[NO_MW_HEADERS]()
    ).toBe(true)
    // Calling the symbol check must not materialize headers on fastSend.
    const fastPayload = (
      plain as unknown as Record<symbol, () => { headers?: Headers }>
    )[FAST_SEND]()
    expect(fastPayload.headers).toBeUndefined()

    // Accessing headers disables the shortcut.
    void plain.headers
    expect(
      (plain as unknown as Record<symbol, () => boolean>)[NO_MW_HEADERS]()
    ).toBe(false)

    // Plain-object and Headers instances without middleware headers preserve the
    // shortcut and stay unmaterialized on fastSend.
    const withPlainHeaders = Response.json(
      { ok: true },
      { headers: { 'x-custom': '1' } }
    )
    expect(
      (withPlainHeaders as unknown as Record<symbol, () => boolean>)[
        NO_MW_HEADERS
      ]()
    ).toBe(true)
    expect(
      (
        withPlainHeaders as unknown as Record<
          symbol,
          () => { headers?: Headers; headersInit?: Record<string, string> }
        >
      )[FAST_SEND]()
    ).toMatchObject({ headers: undefined, headersInit: { 'x-custom': '1' } })

    const inputHeaders = new Headers({ 'x-cors': '*' })
    const withHeadersInstance = Response.json(
      {
        toJSON() {
          inputHeaders.set('x-cors', 'mutated')
          return { ok: true }
        },
      },
      { headers: inputHeaders }
    )
    expect(
      (withHeadersInstance as unknown as Record<symbol, () => boolean>)[
        NO_MW_HEADERS
      ]()
    ).toBe(true)
    expect(
      (
        withHeadersInstance as unknown as Record<
          symbol,
          () => { headers?: Headers; headersInit?: Record<string, string> }
        >
      )[FAST_SEND]()
    ).toMatchObject({ headers: undefined, headersInit: { 'x-cors': '*' } })
    expect(withHeadersInstance.headers.get('x-cors')).toBe('*')
    expect(withHeadersInstance.headers.get('content-type')).toBe(
      'application/json'
    )

    // Middleware headers in either plain-object or Headers init disable the
    // shortcut so AppRouteRouteModule validation rejects them.
    for (const mwHeaders of [
      { 'X-Middleware-Next': '1' },
      { 'x-middleware-rewrite': '/other' },
      new Headers({ 'x-middleware-next': '1' }),
      new Headers({ 'x-middleware-rewrite': '/other' }),
    ] as HeadersInit[]) {
      const mwRes = Response.json({ ok: true }, { headers: mwHeaders })
      expect(
        (mwRes as unknown as Record<symbol, () => boolean>)[NO_MW_HEADERS]?.()
      ).toBeFalsy()
    }

    const withOwnHeaders = Response.json({ ok: true })
    Object.defineProperty(withOwnHeaders, 'headers', {
      value: new Headers({ 'x-middleware-next': '1' }),
    })
    expect(
      (withOwnHeaders as unknown as Record<symbol, () => boolean>)[
        NO_MW_HEADERS
      ]()
    ).toBe(false)
  })

  it('delivers FastResponse with plain-object or Headers init via single-writeHead and settles detached-socket 204 responses', async () => {
    const http = require('node:http') as typeof import('node:http')
    const { NodeNextRequest, NodeNextResponse } =
      require('../base-http/node') as typeof import('../base-http/node')
    const { sendResponseSyncOrAsync } =
      require('../send-response') as typeof import('../send-response')

    const seenHeaderCounts: Record<string, number> = {}
    const server = http.createServer(async (req, res) => {
      const url = req.url || '/'
      const response =
        url === '/plain'
          ? Response.json({ ok: true }, { headers: { 'x-a': '1' } })
          : Response.json(
              { ok: true },
              { headers: new Headers({ 'x-a': '1' }) }
            )
      await sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
      seenHeaderCounts[url] = res.getHeaderNames().length
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as import('node:net').AddressInfo

    try {
      for (const routePath of ['/plain', '/headers']) {
        const res = await fetch(`http://127.0.0.1:${port}${routePath}`)
        expect(res.status).toBe(200)
        expect(res.headers.get('x-a')).toBe('1')
        expect(res.headers.get('content-type')).toBe('application/json')
        expect(await res.json()).toEqual({ ok: true })
        expect(seenHeaderCounts[routePath]).toBe(0)
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    // Detached-socket 204 response settles synchronously instead of hanging.
    const upgradeServer = http.createServer()
    let settledSync = false
    upgradeServer.on('upgrade', (req, socket) => {
      const netSocket = socket as import('node:net').Socket
      const res = new http.ServerResponse(req)
      res.assignSocket(netSocket)
      res.detachSocket(netSocket)
      netSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
      )
      const sent = sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        new Response(null, { status: 204 })
      )
      settledSync = sent === undefined
      Promise.resolve(sent).then(() => netSocket.destroy())
    })
    await new Promise<void>((resolve) =>
      upgradeServer.listen(0, '127.0.0.1', resolve)
    )
    const upgradePort = (
      upgradeServer.address() as import('node:net').AddressInfo
    ).port
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('FastResponse 204 detached-socket hung')),
          2000
        )
        const req = http.get({
          hostname: '127.0.0.1',
          port: upgradePort,
          path: '/ws',
          headers: { connection: 'Upgrade', upgrade: 'websocket' },
        })
        req.on('upgrade', (_r, s) => {
          clearTimeout(timer)
          s.destroy()
          resolve()
        })
        req.on('error', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      expect(settledSync).toBe(true)
    } finally {
      upgradeServer.closeAllConnections()
      await new Promise<void>((resolve) => upgradeServer.close(() => resolve()))
    }
  })
})
