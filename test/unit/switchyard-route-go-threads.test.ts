import { routeGoMaxProcs } from 'next/dist/server/lib/native-route.external'

// The thread limit (GOMAXPROCS) Node starts each Go worker with when
// `next start` runs behind Switchyard. It applies to the workers, which run
// the app's Go handlers, not to Switchyard's own process.
describe('switchyard-route-go-threads', () => {
  const on = {}

  it('leaves workers alone without Switchyard, whatever the environment says', () => {
    // next dev, a custom server or a standalone server.js can have the
    // variable set without running Switchyard.
    expect(
      routeGoMaxProcs({ __NEXT_EXPERIMENTAL_SWITCHYARD: '1' }, 16, false)
    ).toBeUndefined()
    expect(
      routeGoMaxProcs(
        { __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: '2' },
        16,
        false
      )
    ).toBeUndefined()
  })

  it('limits workers to 4 threads on machines with more cores', () => {
    expect(routeGoMaxProcs(on, 16, true)).toBe('4')
  })

  it('limits workers to the available cores on smaller machines', () => {
    // A 2-CPU container on a large host: Go 1.24 would use every host core.
    expect(routeGoMaxProcs(on, 4, true)).toBe('4')
    expect(routeGoMaxProcs(on, 2, true)).toBe('2')
  })

  it('uses __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS when set', () => {
    expect(
      routeGoMaxProcs(
        { ...on, __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: '8' },
        16,
        true
      )
    ).toBe('8')
    // Over GOMAXPROCS, which applies to Switchyard as well as the workers.
    expect(
      routeGoMaxProcs(
        {
          ...on,
          GOMAXPROCS: '12',
          __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: '2',
        },
        16,
        true
      )
    ).toBe('2')
  })

  it("keeps the user's GOMAXPROCS when only that is set", () => {
    expect(
      routeGoMaxProcs({ ...on, GOMAXPROCS: '12' }, 16, true)
    ).toBeUndefined()
    // Also over an override Go wouldn't accept.
    expect(
      routeGoMaxProcs(
        {
          ...on,
          GOMAXPROCS: '12',
          __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: '0',
        },
        16,
        true
      )
    ).toBeUndefined()
  })

  it("replaces a GOMAXPROCS Go wouldn't accept with the default", () => {
    expect(routeGoMaxProcs({ ...on, GOMAXPROCS: '0' }, 16, true)).toBe('4')
  })

  it('accepts the values Go accepts', () => {
    for (const value of ['08', '2147483647']) {
      expect(
        routeGoMaxProcs(
          { ...on, __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: value },
          16,
          true
        )
      ).toBe(value)
    }
  })

  it('ignores a value Go would not accept', () => {
    for (const value of ['', '0', '-1', '+8', '2.5', 'four', '2147483648']) {
      expect(
        routeGoMaxProcs(
          { ...on, __NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS: value },
          16,
          true
        )
      ).toBe('4')
    }
  })
})
