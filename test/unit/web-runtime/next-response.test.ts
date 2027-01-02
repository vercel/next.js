/**
 * @jest-environment @edge-runtime/jest-environment
 */

import { NextResponse } from 'next/dist/server/web/spec-extension/response'

const toJSON = async (response: Response) => ({
  body: await response.json(),
  contentType: response.headers.get('content-type'),
  status: response.status,
})

it('automatically parses and formats JSON', async () => {
  expect(await toJSON(NextResponse.json({ message: 'hello!' }))).toMatchObject({
    contentType: 'application/json',
    body: { message: 'hello!' },
  })

  expect(
    await toJSON(NextResponse.json({ status: 'success' }, { status: 201 }))
  ).toMatchObject({
    contentType: 'application/json',
    body: { status: 'success' },
    status: 201,
  })

  expect(
    await toJSON(
      NextResponse.json({ error: { code: 'bad_request' } }, { status: 400 })
    )
  ).toMatchObject({
    contentType: 'application/json',
    body: { error: { code: 'bad_request' } },
    status: 400,
  })

  expect(await toJSON(NextResponse.json(null))).toMatchObject({
    contentType: 'application/json',
    body: null,
  })

  expect(await toJSON(NextResponse.json(''))).toMatchObject({
    contentType: 'application/json',
    body: '',
  })
})

it('can be cloned', async () => {
  const fetchResponse = await fetch('https://example.vercel.sh')
  const newResponse = new NextResponse(fetchResponse.body, fetchResponse)
  expect(await newResponse.text()).toContain('Example Domain')
  expect(Object.fromEntries(newResponse.headers)).toMatchObject({
    server: 'Vercel',
  })
})

it('can return JSON', async () => {
  const response = NextResponse.json({ hello: 'world' })
  expect(await response.json()).toEqual({ hello: 'world' })
})

it('preserves custom content-type and rejects non-serializable values in NextResponse.json', async () => {
  const custom = NextResponse.json(
    { ok: true },
    { headers: { 'content-type': 'application/problem+json' } }
  )
  expect(custom.headers.get('content-type')).toBe('application/problem+json')
  expect(await custom.json()).toEqual({ ok: true })

  expect(() => NextResponse.json(undefined)).toThrow(TypeError)
})

it('preserves inherited status, statusText, and headers when a Response is passed as init to NextResponse.json', async () => {
  const upstream = new Response(null, {
    status: 422,
    statusText: 'Unprocessable Entity',
    headers: { 'x-upstream': 'true' },
  })
  const response = NextResponse.json({ error: 'invalid' }, upstream)

  expect(response.status).toBe(422)
  expect(response.statusText).toBe('Unprocessable Entity')
  expect(response.headers.get('x-upstream')).toBe('true')
  expect(response.headers.get('content-type')).toBe('application/json')
  expect(await response.json()).toEqual({ error: 'invalid' })
})

it('converts only Fetch init fields once, before serializing the body', () => {
  let reads = 0
  const init = {
    get status() {
      return ++reads === 1 ? 422 : 200
    },
    get unrelated() {
      throw new Error('not a ResponseInit member')
    },
    url: '/relative',
  }
  const response = NextResponse.json({}, init)
  expect(response.status).toBe(422)
  expect(reads).toBe(1)

  const mutable = { status: 409, headers: { 'x-test': 'before' } }
  const result = NextResponse.json(
    {
      toJSON() {
        mutable.status = 200
        mutable.headers['x-test'] = 'after'
        return {}
      },
    },
    mutable
  )
  expect(result.status).toBe(409)
  expect(result.headers.get('x-test')).toBe('before')

  // Non-enumerable getters on ResponseInit must also be converted only once
  let nonEnumReads = 0
  const nonEnumInit = {}
  Object.defineProperty(nonEnumInit, 'status', {
    enumerable: false,
    get() {
      return ++nonEnumReads === 1 ? 201 : 202
    },
  })
  const nonEnumRes = NextResponse.json({}, nonEnumInit)
  expect(nonEnumRes.status).toBe(201)
  expect(nonEnumReads).toBe(1)
})

it('preserves headers identity and live cookies proxy across materialization', async () => {
  const res = NextResponse.json({ ok: true })
  const headersRef = res.headers
  res.cookies.set('a', '1')

  const clone1 = res.clone()
  expect(await clone1.json()).toEqual({ ok: true })
  expect(clone1.headers.getSetCookie()).toEqual(['a=1; Path=/'])

  // Mutations after materialization stay visible on res.headers and subsequent clones
  res.cookies.set('b', '2')
  headersRef.set('x-after', 'yes')
  expect(res.headers).toBe(headersRef)
  expect(res.headers.get('x-after')).toBe('yes')
  expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])

  const clone2 = res.clone()
  expect(clone2.headers.get('x-after')).toBe('yes')
  expect(clone2.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])

  // Body readers (formData, blob) must observe post-materialization Content-Type updates
  const formRes = new NextResponse('a=b')
  const formHeaders = formRes.headers
  formRes.clone()
  formHeaders.set('content-type', 'application/x-www-form-urlencoded')
  const parsed = await formRes.formData()
  expect(parsed.get('a')).toBe('b')

  const blobRes = new NextResponse('hello')
  const blobHeaders = blobRes.headers
  blobRes.clone()
  blobHeaders.set('content-type', 'text/csv')
  const blob = await blobRes.blob()
  expect(blob.type).toBe('text/csv')

  // Mutations to retained headers while blob() / formData() are pending must be observed
  const pendingBlobRes = new NextResponse('hello')
  const pendingBlobHeaders = pendingBlobRes.headers
  const pendingBlob = pendingBlobRes.blob()
  pendingBlobHeaders.set('content-type', 'text/csv')
  expect((await pendingBlob).type).toBe('text/csv')

  const pendingDelRes = new NextResponse('hello')
  const pendingDelHeaders = pendingDelRes.headers
  const pendingDelBlob = pendingDelRes.blob()
  pendingDelHeaders.delete('content-type')
  expect((await pendingDelBlob).type).toBe('')

  const pendingFormRes = new NextResponse('a=b')
  const pendingFormHeaders = pendingFormRes.headers
  const pendingForm = pendingFormRes.formData()
  pendingFormHeaders.set('content-type', 'application/x-www-form-urlencoded')
  expect((await pendingForm).get('a')).toBe('b')
})

it('excludes iterable header objects from the NextResponse record fast path', async () => {
  const makeIterableHeaders = () => ({
    *[Symbol.iterator]() {
      yield ['x-iterable', 'present'] as [string, string]
    },
  })

  const fastSendSym = Symbol.for('next.response.fastSend')
  const jsonRes = NextResponse.json(
    { ok: true },
    { headers: makeIterableHeaders() as unknown as HeadersInit }
  )
  expect(
    (jsonRes as unknown as Record<symbol, () => unknown>)[fastSendSym]()
  ).toBeUndefined()
  expect(jsonRes.headers.get('x-iterable')).toBe('present')
  expect(await jsonRes.json()).toEqual({ ok: true })

  const textRes = new NextResponse('hello', {
    headers: makeIterableHeaders() as unknown as HeadersInit,
  })
  expect(
    (textRes as unknown as Record<symbol, () => unknown>)[fastSendSym]()
  ).toBeUndefined()
  expect(textRes.headers.get('x-iterable')).toBe('present')
  expect(await textRes.text()).toBe('hello')
})

it('supports direct Response.prototype methods and getters on fast NextResponse instances', async () => {
  const res = NextResponse.json(
    { ok: true },
    { status: 201, statusText: 'Created', headers: { 'x-a': '1' } }
  )

  expect(
    Object.getOwnPropertyDescriptor(Response.prototype, 'status')!.get!.call(
      res
    )
  ).toBe(201)
  expect(
    Object.getOwnPropertyDescriptor(
      Response.prototype,
      'statusText'
    )!.get!.call(res)
  ).toBe('Created')
  expect(
    Object.getOwnPropertyDescriptor(Response.prototype, 'ok')!.get!.call(res)
  ).toBe(true)
  expect(
    Object.getOwnPropertyDescriptor(Response.prototype, 'type')!.get!.call(res)
  ).toBe('default')
  expect(
    Object.getOwnPropertyDescriptor(
      Response.prototype,
      'redirected'
    )!.get!.call(res)
  ).toBe(false)
  expect(
    Object.getOwnPropertyDescriptor(Response.prototype, 'bodyUsed')!.get!.call(
      res
    )
  ).toBe(false)

  const headersViaProto = Object.getOwnPropertyDescriptor(
    Response.prototype,
    'headers'
  )!.get!.call(res)
  expect(headersViaProto).toBe(res.headers)
  expect(headersViaProto.get('x-a')).toBe('1')

  const cloned = Response.prototype.clone.call(res)
  expect(await Response.prototype.text.call(res)).toBe('{"ok":true}')
  expect(await Response.prototype.json.call(cloned)).toEqual({ ok: true })
  expect(
    Object.getOwnPropertyDescriptor(Response.prototype, 'bodyUsed')!.get!.call(
      res
    )
  ).toBe(true)

  const formRes = new NextResponse('a=b')
  const formHeaders = formRes.headers
  Response.prototype.clone.call(formRes)
  formHeaders.set('content-type', 'application/x-www-form-urlencoded')
  const parsed = await Response.prototype.formData.call(formRes)
  expect(parsed.get('a')).toBe('b')
})

it('keeps NextResponse.json with Headers init on the lazy fast path while preserving snapshot, cookies, and middleware header checks', async () => {
  const NO_MW_HEADERS = Symbol.for('next.response.noMiddlewareHeaders')
  const FAST_SEND = Symbol.for('next.response.fastSend')

  const input = new Headers({
    'access-control-allow-origin': '*',
    'x-custom': 'before',
  })
  const res = NextResponse.json(
    {
      toJSON() {
        input.set('x-custom', 'after')
        return { ok: true }
      },
    },
    { status: 201, headers: input }
  )

  expect(
    (res as unknown as Record<symbol, () => boolean>)[NO_MW_HEADERS]()
  ).toBe(true)
  expect(
    (
      res as unknown as Record<
        symbol,
        () => {
          status: number
          headers?: Headers
          headersInit?: Record<string, string>
        }
      >
    )[FAST_SEND]()
  ).toMatchObject({
    status: 201,
    headers: undefined,
    headersInit: {
      'access-control-allow-origin': '*',
      'x-custom': 'before',
    },
  })
  expect(res.headers.get('x-custom')).toBe('before')
  expect(res.headers.get('content-type')).toBe('application/json')
  expect(await res.json()).toEqual({ ok: true })

  // Custom content-type in Headers init is preserved.
  const customCt = NextResponse.json(
    { ok: true },
    { headers: new Headers({ 'content-type': 'application/vnd.api+json' }) }
  )
  expect(customCt.headers.get('content-type')).toBe('application/vnd.api+json')

  // Set-Cookie in Headers init falls back to preserve initialCookies jar.
  const withCookie = NextResponse.json(
    { ok: true },
    { headers: new Headers({ 'set-cookie': 'a=1; Path=/' }) }
  )
  expect(withCookie.cookies.get('a')?.value).toBe('1')

  // Middleware headers in Headers or plain-object init disable the shortcut.
  const withMwHeaders = NextResponse.json(
    { ok: true },
    { headers: new Headers({ 'x-middleware-next': '1' }) }
  )
  expect(
    (withMwHeaders as unknown as Record<symbol, () => boolean>)[NO_MW_HEADERS]()
  ).toBe(false)
})
