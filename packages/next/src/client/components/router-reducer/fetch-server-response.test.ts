const mockFetch = jest.fn()
const mockCreateFromReadableStream = jest.fn()
const mockGetNavigationBuildId = jest.fn(() => 'build-123')

jest.mock('react-server-dom-webpack/client', () => ({
  createFromReadableStream: (...args: unknown[]) =>
    mockCreateFromReadableStream(...args),
}))

jest.mock('../segment-cache/fetch', () => ({
  fetch: (...args: unknown[]) => mockFetch(...args),
}))

jest.mock('../../app-call-server', () => ({
  callServer: jest.fn(),
}))

jest.mock('../../app-find-source-map-url', () => ({
  findSourceMapURL: jest.fn(),
}))

jest.mock('../../flight-data-helpers', () => ({
  prepareFlightRouterStateForRequest: jest.fn(() => '[]'),
}))

jest.mock('./set-cache-busting-search-param', () => ({
  setCacheBustingSearchParam: jest.fn(async () => {}),
}))

jest.mock('../../../shared/lib/deployment-id', () => ({
  getDeploymentId: jest.fn(() => undefined),
}))

jest.mock('../../navigation-build-id', () => ({
  getNavigationBuildId: () => mockGetNavigationBuildId(),
}))

import type { FlightRouterState } from '../../../shared/lib/app-router-types'
import { RSC_CONTENT_TYPE_HEADER } from '../app-router-headers'
import {
  fetchServerResponse,
  stripIsPartialByte,
} from './fetch-server-response'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function makeStream(
  chunks: Array<string>,
  onCancel?: jest.Mock
): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]))
      } else {
        controller.close()
      }
    },
    cancel(reason) {
      onCancel?.(reason)
    },
  })
}

async function readStreamText(
  stream: ReadableStream<Uint8Array>
): Promise<string> {
  const reader = stream.getReader()
  const parts: string[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(decoder.decode(value, { stream: true }))
  }
  parts.push(decoder.decode())
  return parts.join('')
}

function makeRscResponse(
  body: ReadableStream<Uint8Array>,
  url = 'http://localhost:3000/target?_rsc=abc'
) {
  return {
    ok: true,
    redirected: false,
    status: 200,
    url,
    headers: new Headers({ 'content-type': RSC_CONTENT_TYPE_HEADER }),
    body,
  }
}

const dummyFlightRouterState = [
  '',
  {},
  null,
  'refetch',
] as unknown as FlightRouterState

describe('stripIsPartialByte', () => {
  const originalCacheComponents = process.env.__NEXT_CACHE_COMPONENTS

  afterEach(() => {
    if (originalCacheComponents === undefined) {
      delete process.env.__NEXT_CACHE_COMPONENTS
    } else {
      process.env.__NEXT_CACHE_COMPONENTS = originalCacheComponents
    }
  })

  it('strips "~" marker and marks explicitly partial', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(makeStream(['~0:{"a":1}\n']))
    expect(result.isPartial).toBe(true)
    expect(result.hasMarker).toBe(true)
    expect(await readStreamText(result.stream)).toBe('0:{"a":1}\n')
  })

  it('strips "#" marker and marks explicitly complete', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(makeStream(['#0:{"a":1}\n']))
    expect(result.isPartial).toBe(false)
    expect(result.hasMarker).toBe(true)
    expect(await readStreamText(result.stream)).toBe('0:{"a":1}\n')
  })

  it('handles a standalone 1-byte "~" chunk followed by payload chunks', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(
      makeStream(['~', '0:{"ok":true}\n'])
    )
    expect(result.isPartial).toBe(true)
    expect(result.hasMarker).toBe(true)
    expect(await readStreamText(result.stream)).toBe('0:{"ok":true}\n')
  })

  it('handles a standalone 1-byte "#" chunk with no remaining chunks', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(makeStream(['#']))
    expect(result.isPartial).toBe(false)
    expect(result.hasMarker).toBe(true)
    expect(await readStreamText(result.stream)).toBe('')
  })

  it('returns hasMarker false and preserves bytes for unmarked stream when Cache Components is enabled', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(makeStream(['0:{"a":1}\n']))
    expect(result.isPartial).toBe(true)
    expect(result.hasMarker).toBe(false)
    expect(await readStreamText(result.stream)).toBe('0:{"a":1}\n')
  })

  it('returns hasMarker false and isPartial false for unmarked stream when Cache Components is disabled', async () => {
    delete process.env.__NEXT_CACHE_COMPONENTS
    const result = await stripIsPartialByte(makeStream(['0:{"a":1}\n']))
    expect(result.isPartial).toBe(false)
    expect(result.hasMarker).toBe(false)
    expect(await readStreamText(result.stream)).toBe('0:{"a":1}\n')
  })

  it('returns hasMarker false for empty stream', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const result = await stripIsPartialByte(makeStream([]))
    expect(result.isPartial).toBe(true)
    expect(result.hasMarker).toBe(false)
    expect(await readStreamText(result.stream)).toBe('')
  })

  it('forwards cancel to the underlying stream reader', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const onCancel = jest.fn()
    const result = await stripIsPartialByte(
      makeStream(['~0:{"a":1}\n', '1:"more"\n'], onCancel)
    )
    await result.stream.cancel('not-needed')
    expect(onCancel).toHaveBeenCalledWith('not-needed')
  })

  it('handles cancel cleanly while pull is awaiting a pending chunk', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const onCancel = jest.fn()
    let pulls = 0
    const pending = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) {
          controller.enqueue(encoder.encode('~'))
        }
        // Leave second pull pending until canceled.
      },
      cancel(reason) {
        onCancel(reason)
      },
    })

    const result = await stripIsPartialByte(pending)
    const reader = result.stream.getReader()
    const readPromise = reader.read()
    await Promise.resolve()
    await reader.cancel('aborted')
    const readResult = await readPromise
    expect(readResult.done).toBe(true)
    expect(onCancel).toHaveBeenCalledWith('aborted')
  })
})

describe('fetchServerResponse partial payload fallback', () => {
  const originalCacheComponents = process.env.__NEXT_CACHE_COMPONENTS
  const originalLocation = globalThis.location
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: 'http://localhost:3000' },
    })
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    if (originalCacheComponents === undefined) {
      delete process.env.__NEXT_CACHE_COMPONENTS
    } else {
      process.env.__NEXT_CACHE_COMPONENTS = originalCacheComponents
    }
    if (originalLocation === undefined) {
      delete (globalThis as Record<string, unknown>).location
    } else {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })

  it('falls back silently to MPA navigation preserving hash when "~" marker is received with Cache Components', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const onCancel = jest.fn()
    let decodedText: string | undefined
    let rejectionObserved = false
    mockFetch.mockResolvedValueOnce(
      makeRscResponse(
        makeStream(['~0:{"b":"build-123"}\n', '1:"pending"\n'], onCancel)
      )
    )
    mockCreateFromReadableStream.mockImplementationOnce(
      async (stream: ReadableStream<Uint8Array>) => {
        decodedText = await readStreamText(stream)
        if (!decodedText) {
          rejectionObserved = true
          throw new Error('Connection closed.')
        }
        return { b: 'build-123', q: '', S: true }
      }
    )

    const result = await fetchServerResponse(
      new URL('http://localhost:3000/target#section'),
      { flightRouterState: dummyFlightRouterState, nextUrl: null }
    )

    // Allow microtasks from decodeNavigationResponse to settle.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(result).toBe('http://localhost:3000/target#section')
    expect(mockCreateFromReadableStream).toHaveBeenCalledTimes(1)
    expect(decodedText).toBe('')
    expect(rejectionObserved).toBe(true)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it('falls back silently for a standalone 1-byte "~" chunk and preserves hash across redirect', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    const onCancel = jest.fn()
    let decodedText: string | undefined
    mockFetch.mockResolvedValueOnce({
      ...makeRscResponse(
        // Include a trailing chunk so the underlying stream stays open if
        // the wrapper stream eagerly pulls chunk 2 after a 1-byte marker.
        makeStream(['~', '0:{"b":"build-123"}\n', '1:"pending"\n'], onCancel),
        'http://localhost:3000/redirected?_rsc=abc'
      ),
      redirected: true,
    })
    mockCreateFromReadableStream.mockImplementationOnce(
      async (stream: ReadableStream<Uint8Array>) => {
        decodedText = await readStreamText(stream)
        if (!decodedText) {
          throw new Error('Connection closed.')
        }
        return { b: 'build-123', q: '', S: true }
      }
    )

    const result = await fetchServerResponse(
      new URL('http://localhost:3000/target#section'),
      { flightRouterState: dummyFlightRouterState, nextUrl: null }
    )

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(result).toBe('http://localhost:3000/redirected#section')
    expect(decodedText).toBe('')
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it('continues SPA navigation for complete ("#") response with Cache Components', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    let decodedText: string | undefined
    mockFetch.mockResolvedValueOnce(
      makeRscResponse(makeStream(['#0:{"b":"build-123"}\n']))
    )
    mockCreateFromReadableStream.mockImplementationOnce(
      async (stream: ReadableStream<Uint8Array>) => {
        decodedText = await readStreamText(stream)
        return { b: 'build-123', q: '', S: true }
      }
    )

    const result = await fetchServerResponse(
      new URL('http://localhost:3000/target'),
      { flightRouterState: dummyFlightRouterState, nextUrl: null }
    )

    expect(decodedText).toBe('0:{"b":"build-123"}\n')
    expect(typeof result).toBe('object')
    if (typeof result === 'object') {
      expect(result.isResponsePartial).toBe(false)
    }
  })

  it('continues SPA navigation for unmarked dynamic response with Cache Components', async () => {
    process.env.__NEXT_CACHE_COMPONENTS = 'true'
    let decodedText: string | undefined
    mockFetch.mockResolvedValueOnce(
      makeRscResponse(makeStream(['0:{"b":"build-123"}\n']))
    )
    mockCreateFromReadableStream.mockImplementationOnce(
      async (stream: ReadableStream<Uint8Array>) => {
        decodedText = await readStreamText(stream)
        return { b: 'build-123', q: '', S: true }
      }
    )

    const result = await fetchServerResponse(
      new URL('http://localhost:3000/target'),
      { flightRouterState: dummyFlightRouterState, nextUrl: null }
    )

    expect(decodedText).toBe('0:{"b":"build-123"}\n')
    expect(typeof result).toBe('object')
    if (typeof result === 'object') {
      expect(result.isResponsePartial).toBe(true)
    }
  })

  it('does not strip byte or fall back when Cache Components is disabled', async () => {
    delete process.env.__NEXT_CACHE_COMPONENTS
    let decodedText: string | undefined
    mockFetch.mockResolvedValueOnce(
      makeRscResponse(makeStream(['~0:{"b":"build-123"}\n']))
    )
    mockCreateFromReadableStream.mockImplementationOnce(
      async (stream: ReadableStream<Uint8Array>) => {
        decodedText = await readStreamText(stream)
        return { b: 'build-123', q: '', S: true }
      }
    )

    const result = await fetchServerResponse(
      new URL('http://localhost:3000/target'),
      { flightRouterState: dummyFlightRouterState, nextUrl: null }
    )

    expect(decodedText).toBe('~0:{"b":"build-123"}\n')
    expect(typeof result).toBe('object')
    if (typeof result === 'object') {
      expect(result.isResponsePartial).toBe(false)
    }
  })
})
