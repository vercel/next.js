// Logs a single line so that the test can attribute it to a route.
export function logCaughtError(label: string, error: unknown) {
  const { message, digest } = error as Error & { digest?: string }
  console.error(`[${label}] ${JSON.stringify({ message, digest })}`)
}
