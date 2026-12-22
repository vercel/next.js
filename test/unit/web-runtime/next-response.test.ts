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
})
