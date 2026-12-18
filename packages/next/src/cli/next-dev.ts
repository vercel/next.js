// Keep the existing synchronous require path for programmatic CLI users.
export type { NextDevOptions } from './next-dev.mjs'

export const nextDev: typeof import('./next-dev.mjs').nextDev = async (
  ...args
) => {
  const command = await import('./next-dev.mjs')
  return command.nextDev(...args)
}
