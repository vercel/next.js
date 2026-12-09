import type { NextInstance } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'
import { join } from 'path'

export async function buildWithSalts(
  next: NextInstance,
  opts: {
    configSalt?: string
    envSalt?: string
    experimentalAdapterSalt?: string
    adapterSalt?: string
  }
) {
  const env: Record<string, string> = {}
  if (opts.configSalt) env.OUTPUT_HASH_SALT_CONFIG = opts.configSalt
  if (opts.envSalt) env.NEXT_HASH_SALT = opts.envSalt
  if (opts.experimentalAdapterSalt)
    env.EXPERIMENTAL_OUTPUT_HASH_SALT_CONFIG = opts.experimentalAdapterSalt
  if (opts.adapterSalt) env.ADAPTER_HASH_SALT = opts.adapterSalt
  await next.clean()
  await next.build({ env })
  const chunks = (
    await listClientChunks(join(next.testDir, next.distDir))
  ).filter((f) => f.includes('/chunks/') && f.endsWith('.js'))
  return chunks.sort()
}
