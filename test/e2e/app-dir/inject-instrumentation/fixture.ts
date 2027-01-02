import { FileRef } from 'e2e-utils'
import { join } from 'path'

export function fixture(
  config: 'inject' | 'page-ext' | 'omitted' | 'externals',
  extra = {}
) {
  return {
    app: new FileRef(join(__dirname, 'app')),
    // The externals fixture exercises Node.js package resolution. Middleware
    // behavior is covered by the other fixtures.
    ...(config !== 'externals'
      ? { 'middleware.ts': new FileRef(join(__dirname, 'middleware.ts')) }
      : {}),
    ...(config !== 'omitted'
      ? { injected: new FileRef(join(__dirname, 'injected')) }
      : {}),
    'next.config.ts': new FileRef(
      join(__dirname, 'fixtures', config, 'next.config.ts')
    ),
    ...extra,
  }
}
