// Evaluating this module leaves a trace in the thread that does it.
Reflect.set(globalThis, '__USE_WORKER_TEST_MAIN_ONLY', true)

export const title = 'inline workers'
