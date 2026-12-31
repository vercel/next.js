'use worker'

// This state lives in the thread that evaluates the module: in the worker when
// the functions are called from the browser.
let count = 0

export async function increment(): Promise<number> {
  return ++count
}

export async function getCount(): Promise<number> {
  return count
}

export async function whereAmI(): Promise<'worker' | 'window' | 'server'> {
  if ('WorkerGlobalScope' in globalThis) {
    return 'worker'
  }
  return 'document' in globalThis ? 'window' : 'server'
}

export async function roundTrip<T>(value: T): Promise<T> {
  return value
}

export async function fail(message: string): Promise<never> {
  throw new RangeError(message)
}
