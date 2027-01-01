export async function register() {
  if (
    process.env.NEXT_RUNTIME === 'nodejs' &&
    process.env.LOAD_EXTERNAL_HEAD_IN_INSTRUMENTATION
  ) {
    await import('external-head')
    console.log('instrumentation loaded external-head')
  }
}
