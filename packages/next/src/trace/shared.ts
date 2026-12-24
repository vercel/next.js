import { randomBytes } from 'node:crypto'

let _traceGlobals: Map<string, any> | undefined = (
  global as typeof globalThis & { _traceGlobals?: Map<string, any> }
)._traceGlobals

if (!_traceGlobals) {
  _traceGlobals = new Map()
}
;(
  global as typeof globalThis & { _traceGlobals?: typeof _traceGlobals }
)._traceGlobals = _traceGlobals

export const traceGlobals: Map<string, any> = _traceGlobals
export const setGlobal = (key: string, val: any) => {
  traceGlobals.set(key, val)
}

export const traceId =
  process.env.TRACE_ID ||
  process.env.NEXT_PRIVATE_TRACE_ID ||
  randomBytes(8).toString('hex')
