// Kept free of storage imports so next start avoids loading conf.
export function isTelemetryDisabledByEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(env.NEXT_TELEMETRY_DISABLED) || env.DO_NOT_TRACK === '1'
}
