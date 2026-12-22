// Keep the existing synchronous require path for programmatic CLI users.
export type { NextBuildOptions } from './next-build.mjs'
export { saveCpuProfile } from '../server/lib/cpu-profile'

export const nextBuild: typeof import('./next-build.mjs').nextBuild = async (
  ...args
) => {
  const command = await import('./next-build.mjs')
  return command.nextBuild(...args)
}
