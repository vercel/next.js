// Keep the existing synchronous require path for programmatic CLI users.
export type { NextStartOptions } from './next-start.mjs'

export const nextStart: typeof import('./next-start.mjs').nextStart = async (
  ...args
) => {
  const command = await import('./next-start.mjs')
  return command.nextStart(...args)
}
