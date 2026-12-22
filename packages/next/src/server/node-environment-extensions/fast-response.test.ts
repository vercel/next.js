/* eslint-env jest */
/**
 * @jest-environment node
 */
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
    lockReader.releaseLock()
    expect(lockRes.bodyUsed).toBe(false)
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
  })
})
