import type { RequestStore } from '../../../app-render/work-unit-async-storage.external'
import { RequestCookies, ResponseCookies } from '../cookies'
import {
  ReadonlyRequestCookiesError,
  RequestCookiesAdapter,
  MutableRequestCookiesAdapter,
} from './request-cookies'

describe('RequestCookiesAdapter', () => {
  it('should be able to create a new instance from a RequestCookies', () => {
    const headers = new Headers({ cookie: 'foo=bar; bar=foo' })
    const cookies = new RequestCookies(headers)

    const sealed = RequestCookiesAdapter.seal(cookies)
    expect(sealed).toBeInstanceOf(RequestCookies)

    expect(sealed.get('foo')).toEqual({ name: 'foo', value: 'bar' })
    expect(sealed.get('bar')).toEqual({ name: 'bar', value: 'foo' })

    // These methods are not available on the sealed instance
    expect(() => sealed.set('foo', 'bar2')).toThrow(ReadonlyRequestCookiesError)
    expect(() => sealed.delete('foo')).toThrow(ReadonlyRequestCookiesError)
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    expect(() => (sealed as any).clear()).toThrow(ReadonlyRequestCookiesError)

    // Ensure nothing was actually changed.
    expect(sealed.get('foo')).toEqual({ name: 'foo', value: 'bar' })
    expect(sealed.get('bar')).toEqual({ name: 'bar', value: 'foo' })
  })
  it('should be able to create a new instance from an empty RequestCookies', () => {
    const headers = new Headers({})
    const cookies = new RequestCookies(headers)

    const sealed = RequestCookiesAdapter.seal(cookies)
    expect(sealed).toBeInstanceOf(RequestCookies)

    expect(sealed.get('foo')).toEqual(undefined)
    expect(sealed.get('bar')).toEqual(undefined)

    // These methods are not available on the sealed instance
    expect(() => sealed.set('foo', 'bar2')).toThrow(ReadonlyRequestCookiesError)
    expect(() => sealed.delete('foo')).toThrow(ReadonlyRequestCookiesError)
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    expect(() => (sealed as any).clear()).toThrow(ReadonlyRequestCookiesError)

    // Ensure nothing was actually changed.
    expect(sealed.get('foo')).toEqual(undefined)
    expect(sealed.get('bar')).toEqual(undefined)
  })
})

describe('MutableRequestCookiesAdapter', () => {
  it('supports chained set calls and preserves wrapping', () => {
    const headers = new Headers({})
    const underlyingCookies = new RequestCookies(headers)
    const onUpdateCookies = jest.fn<void, [string[]]>()

    const wrappedCookies = MutableRequestCookiesAdapter.wrap(
      underlyingCookies,
      onUpdateCookies
    )

    const returned = wrappedCookies.set('foo', '1').set('bar', '2')

    expect(returned).toBe(wrappedCookies)
    expect(onUpdateCookies).toHaveBeenCalledWith([
      expect.stringContaining('foo=1'),
    ])
    expect(onUpdateCookies).toHaveBeenCalledWith([
      expect.stringContaining('foo=1'),
      expect.stringContaining('bar=2'),
    ])
  })

  it('supports chained delete calls and preserves wrapping', () => {
    const headers = new Headers({})
    const underlyingCookies = new RequestCookies(headers)
    underlyingCookies.set('foo', '1').set('bar', '2')

    const onUpdateCookies = jest.fn<void, [string[]]>()
    const wrappedCookies = MutableRequestCookiesAdapter.wrap(
      underlyingCookies,
      onUpdateCookies
    )

    const returned = wrappedCookies.delete('foo').delete('bar')

    expect(returned).toBe(wrappedCookies)
    expect(onUpdateCookies).toHaveBeenCalledWith([
      expect.stringContaining('foo=;'),
    ])
    expect(onUpdateCookies).toHaveBeenCalledWith([
      expect.stringContaining('foo=;'),
      expect.stringContaining('bar=;'),
    ])
  })
})

describe('wrapWithMutableAccessCheck', () => {
  let workUnitAsyncStorage: typeof import('../../../app-render/work-unit-async-storage.external').workUnitAsyncStorage
  let createCookiesWithMutableAccessCheck: typeof import('./request-cookies').createCookiesWithMutableAccessCheck

  beforeAll(() => {
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    ;(globalThis as any).AsyncLocalStorage ??= (
      require('node:async_hooks') as typeof import('node:async_hooks')
    ).AsyncLocalStorage
    jest.resetModules()
    workUnitAsyncStorage = (
      require('../../../app-render/work-unit-async-storage.external') as typeof import('../../../app-render/work-unit-async-storage.external')
    ).workUnitAsyncStorage
    createCookiesWithMutableAccessCheck = (
      require('./request-cookies') as typeof import('./request-cookies')
    ).createCookiesWithMutableAccessCheck
  })

  const createMockRequestStore = (phase: RequestStore['phase']) => {
    const headers = new Headers({})
    const underlyingCookies = new ResponseCookies(headers)

    return {
      type: 'request',
      phase,
      mutableCookies: underlyingCookies,
    } as RequestStore
  }

  it('prevents setting cookies in the render phase', () => {
    const requestStore = createMockRequestStore('action')
    workUnitAsyncStorage.run(requestStore, () => {
      const cookies = createCookiesWithMutableAccessCheck(requestStore)

      // simulate changing phases
      requestStore.phase = 'render'

      const EXPECTED_ERROR =
        /Cookies can only be modified in a Server Action or Route Handler\./

      expect(() => {
        cookies.set('foo', '1')
      }).toThrow(EXPECTED_ERROR)

      expect(cookies.get('foo')).toBe(undefined)
    })
  })

  it('prevents deleting cookies in the render phase', () => {
    const requestStore = createMockRequestStore('action')
    workUnitAsyncStorage.run(requestStore, () => {
      const cookies = createCookiesWithMutableAccessCheck(requestStore)
      cookies.set('foo', '1')

      // simulate changing phases
      requestStore.phase = 'render'

      const EXPECTED_ERROR =
        /Cookies can only be modified in a Server Action or Route Handler\./

      expect(() => {
        cookies.delete('foo')
      }).toThrow(EXPECTED_ERROR)
      expect(cookies.get('foo')?.value).toEqual('1')
    })
  })
})

describe('MutableRequestCookiesAdapter revalidation behavior', () => {
  let workAsyncStorage: typeof import('../../../app-render/work-async-storage.external').workAsyncStorage
  let ActionDidRevalidateStaticAndDynamic: typeof import('../../../../shared/lib/action-revalidation-kind').ActionDidRevalidateStaticAndDynamic
  let MutableRequestCookiesAdapterFresh: typeof import('./request-cookies').MutableRequestCookiesAdapter

  beforeAll(() => {
    // Polyfill AsyncLocalStorage for Jest environment if missing
    // eslint-disable-next-line @next/internal/no-as-any
    ;(globalThis as any).AsyncLocalStorage ??= (
      require('node:async_hooks') as typeof import('node:async_hooks')
    ).AsyncLocalStorage
    jest.resetModules()
    workAsyncStorage = (
      require('../../../app-render/work-async-storage.external') as typeof import('../../../app-render/work-async-storage.external')
    ).workAsyncStorage
    ActionDidRevalidateStaticAndDynamic = (
      require('../../../../shared/lib/action-revalidation-kind') as typeof import('../../../../shared/lib/action-revalidation-kind')
    ).ActionDidRevalidateStaticAndDynamic
    MutableRequestCookiesAdapterFresh = (
      require('./request-cookies') as typeof import('./request-cookies')
    ).MutableRequestCookiesAdapter
  })

  type WorkStore =
    import('../../../app-render/work-async-storage.external').WorkStore

  const runWithWorkStore = (
    initialCookies: Record<string, string>,
    fn: (
      wrapped: ResponseCookies,
      workStore: Pick<WorkStore, 'pathWasRevalidated'>,
      onUpdateCookies: jest.Mock
    ) => void
  ) => {
    const underlyingCookies = new RequestCookies(new Headers())
    for (const [key, value] of Object.entries(initialCookies)) {
      underlyingCookies.set(key, value)
    }
    const onUpdateCookies = jest.fn<void, [string[]]>()
    const wrapped = MutableRequestCookiesAdapterFresh.wrap(
      underlyingCookies,
      onUpdateCookies
    )
    const workStore = {} as WorkStore
    workAsyncStorage.run(workStore, () => {
      fn(wrapped, workStore, onUpdateCookies)
    })
  }

  it('revalidates when setting a new cookie', () => {
    runWithWorkStore({}, (wrapped, workStore, onUpdateCookies) => {
      wrapped.set('foo', 'bar')
      expect(workStore.pathWasRevalidated).toBe(
        ActionDidRevalidateStaticAndDynamic
      )
      expect(onUpdateCookies).toHaveBeenCalledWith([
        expect.stringContaining('foo=bar'),
      ])
    })
  })

  it('revalidates when changing an existing cookie value', () => {
    runWithWorkStore({ foo: 'bar' }, (wrapped, workStore) => {
      wrapped.set('foo', 'baz')
      expect(workStore.pathWasRevalidated).toBe(
        ActionDidRevalidateStaticAndDynamic
      )
    })
  })

  it('does not revalidate when setting an existing cookie to the same non-expiring value', () => {
    runWithWorkStore({ foo: 'bar' }, (wrapped, workStore, onUpdateCookies) => {
      wrapped.set('foo', 'bar', { path: '/' })
      expect(workStore.pathWasRevalidated).toBeUndefined()
      expect(onUpdateCookies).toHaveBeenCalledWith([
        expect.stringContaining('foo=bar'),
      ])
    })
  })

  it('revalidates when expiring an existing cookie via maxAge: 0', () => {
    runWithWorkStore({ foo: 'bar' }, (wrapped, workStore) => {
      wrapped.set('foo', 'bar', { maxAge: 0 })
      expect(workStore.pathWasRevalidated).toBe(
        ActionDidRevalidateStaticAndDynamic
      )
    })
  })

  it('revalidates when deleting an existing cookie', () => {
    runWithWorkStore({ foo: 'bar' }, (wrapped, workStore) => {
      wrapped.delete('foo')
      expect(workStore.pathWasRevalidated).toBe(
        ActionDidRevalidateStaticAndDynamic
      )
    })
  })

  it('does not revalidate when deleting a non-existent cookie', () => {
    runWithWorkStore({}, (wrapped, workStore, onUpdateCookies) => {
      wrapped.delete('missing')
      expect(workStore.pathWasRevalidated).toBeUndefined()
      expect(onUpdateCookies).toHaveBeenCalledWith([
        expect.stringContaining('missing=;'),
      ])
    })
  })
})
