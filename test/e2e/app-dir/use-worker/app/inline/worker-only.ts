// Evaluating this module leaves a trace in the thread that does it.
Reflect.set(globalThis, '__USE_WORKER_TEST_WORKER_ONLY', true)

export function slowSquare(value: number): number {
  return value * value
}
