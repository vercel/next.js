import { nextTestSetup } from 'e2e-utils'
import { type fetchViaHTTP, retry } from 'next-test-utils'
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher'
import { getRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex'

export async function expectParameterParity(
  pattern: string,
  fetchPath: (path: string) => ReturnType<typeof fetchViaHTTP>
) {
  const reference = getRouteMatcher(getRouteRegex(pattern))
  const prefix = pattern.slice(0, pattern.indexOf('/['))
  const single = pattern.endsWith('/[id]')
  for (const encoded of [
    'a%2Fb',
    'a%252Fb',
    'caf%C3%A9',
    '%F0%9F%98%80',
    'one+two',
    '%255Bslug%255D',
    '_NEXTSEP_first',
    '_NEXTSEP__NEXTSEP_first',
  ]) {
    const path = `${prefix}/${encoded}${single ? '' : '/_NEXTSEP_tail%252Fend'}`
    const params = reference(path)
    if (params === false) throw new Error(`Reference did not match ${path}`)
    const response = await fetchPath(path)
    expect(response.status).toBe(single ? 201 : 200)
    const body = await response.json()
    if (single) {
      expect(body.id).toEqual(params.id)
      expect(body.privateMetadata).toBe(false)
    } else if (Array.isArray(body)) {
      expect(body).toEqual(params.slug)
    } else {
      expect(body.params).toEqual(params.slug)
      expect(body.value).toEqual((params.slug as string[]).join('/'))
    }
    if (!Array.isArray(body)) {
      expect(body.path).toBe(path)
      expect(body.requestURI).toBe(path)
    }
  }
  if (pattern.endsWith('/[[...slug]]')) {
    expect(reference(prefix)).toEqual({})
    const response = await fetchPath(prefix)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ params: null, value: '' })
  }
  for (const encoded of [
    '%FF',
    '%C0%AF',
    '%ED%A0%80',
    '%F0%80%80%80',
    '%invalid',
  ]) {
    const path = `${prefix}/${encoded}`
    expect(() => reference(path)).toThrow('failed to decode param')
    expect((await fetchPath(path)).status).toBe(400)
  }
}

export async function expectAutomaticMethods(
  fetchMethod: (method: string) => ReturnType<typeof fetchViaHTTP>
) {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await fetchMethod(method)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-handled-by')).toBe(method)
    expect(await response.text()).toBe(method)
  }
  const head = await fetchMethod('HEAD')
  expect(head.status).toBe(200)
  expect(head.headers.get('x-handled-by')).toBe('GET')
  expect(await head.text()).toBe('')
  const options = await fetchMethod('OPTIONS')
  expect(options.status).toBe(204)
  expect(options.headers.get('allow')).toBe(
    'DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT'
  )
  expect(await options.text()).toBe('')
}

export async function expectExplicitMethods(
  fetchMethod: (method: string) => ReturnType<typeof fetchViaHTTP>
) {
  const get = await fetchMethod('GET')
  expect(get.status).toBe(200)
  expect(get.headers.get('x-handled-by')).toBe('GET')
  expect(await get.text()).toBe('GET')
  const head = await fetchMethod('HEAD')
  expect(head.status).toBe(202)
  expect(head.headers.get('x-handled-by')).toBe('HEAD')
  expect(await head.text()).toBe('')
  const options = await fetchMethod('OPTIONS')
  expect(options.status).toBe(202)
  expect(options.headers.get('x-handled-by')).toBe('OPTIONS')
  expect(options.headers.get('allow')).toBe('OPTIONS')
  expect(await options.text()).toBe('explicit OPTIONS')
  const missing = await fetchMethod('POST')
  expect(missing.status).toBe(405)
  expect(await missing.text()).toBe('')
}

export function setupNativeGoRouteTest(
  fixtureDir: string,
  { skipStart }: { skipStart?: boolean } = {}
) {
  const { next, isNextStart, isNextDeploy } = nextTestSetup({
    files: fixtureDir,
    skipStart,
    env: {
      // Node's route-table watcher also needs polling in this fixture.
      WATCHPACK_POLLING: '50',
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })
  const nativePids = new Set<number>()
  const data = async (url = '/native/example') => {
    const response = await next.fetch(url)
    expect(response.status).toBe(201)
    const result = await response.json()
    nativePids.add(result.pid)
    return result
  }
  const lifecyclePid = () =>
    retry(async () => {
      const response = await next.fetch('/lifecycle')
      expect(response.status).toBe(200)
      const { pid } = await response.json()
      nativePids.add(pid)
      return pid as number
    }, 30_000)
  afterAll(async () => {
    if (isNextDeploy) return
    for (const pid of nativePids) {
      await retry(async () => {
        expect(() => process.kill(pid, 0)).toThrow()
      })
    }
  })

  return { next, isNextStart, data, lifecyclePid, nativePids }
}
