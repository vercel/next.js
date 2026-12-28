type FlightTee = {
  _rowsByValue?: number
}

type FlightClientExports = {
  createTee?: (...args: unknown[]) => FlightTee
  createFromTee?: (tee: FlightTee) => unknown
}

type FlightSidecarFactory = (
  sidecarRequire: (id: string) => unknown
) => FlightClientExports

type FlightTeeProbeState = {
  createTeeCalls: number
  createFromTeeCalls: number
  tees: FlightTee[]
}

const globalForProbe = globalThis as typeof globalThis & {
  __flightTeeProbe?: FlightTeeProbeState
}

export function register() {
  if (
    process.env.NEXT_RUNTIME !== 'nodejs' ||
    process.env.TEST_FLIGHT_TEE_PROBE !== '1'
  ) {
    return
  }

  const probe: FlightTeeProbeState = (globalForProbe.__flightTeeProbe ??= {
    createTeeCalls: 0,
    createFromTeeCalls: 0,
    tees: [],
  })

  const Module = require('node:module') as {
    _load: (
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean
    ) => unknown
  }
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    const exported = origLoad.call(this, request, parent, isMain)
    if (
      typeof request === 'string' &&
      request.includes('flight-turbopack-client-experimental.runtime.') &&
      typeof exported === 'function'
    ) {
      const origFactory = exported as FlightSidecarFactory
      return function wrappedFactory(sidecarRequire: (id: string) => unknown) {
        const client = origFactory(sidecarRequire)
        if (
          typeof client.createTee === 'function' &&
          typeof client.createFromTee === 'function'
        ) {
          const origCreateTee = client.createTee
          const origCreateFromTee = client.createFromTee
          client.createTee = (...args: unknown[]) => {
            probe.createTeeCalls++
            return origCreateTee(...args)
          }
          client.createFromTee = (tee: FlightTee) => {
            probe.createFromTeeCalls++
            probe.tees.push(tee)
            return origCreateFromTee(tee)
          }
        }
        return client
      }
    }
    return exported
  }
}
