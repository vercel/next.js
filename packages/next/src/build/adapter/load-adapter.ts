import { pathToFileURL } from 'url'
import { interopDefault } from '../../lib/interop-default'
import type { NextAdapter } from './build-complete'

export async function loadAdapter(adapterPath: string): Promise<NextAdapter> {
  return interopDefault(
    await import(pathToFileURL(require.resolve(adapterPath)).href)
  ) as NextAdapter
}
