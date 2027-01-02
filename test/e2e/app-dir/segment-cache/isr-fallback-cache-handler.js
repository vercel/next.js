const {
  default: FileSystemCache,
} = require('next/dist/server/lib/incremental-cache/file-system-cache')

module.exports = class IncrementalCacheHandler extends FileSystemCache {
  constructor(ctx) {
    super(ctx)
    const headers = ctx._requestHeaders
    // Static prefetch headers can be stripped before cache lookup. Leave the
    // runtime prefetch (which carries '2') free to read the concrete entry.
    this.forceFallback =
      headers?.['x-test-force-fallback'] === '1' &&
      headers['next-router-prefetch'] !== '2'
  }

  async get(key, ctx) {
    // Keep the real fallback shell available, but hide the concrete entry
    // until the test is ready for the client to observe the upgrade.
    if (this.forceFallback && ctx.kind === 'APP_PAGE' && !ctx.isFallback) {
      return null
    }
    return super.get(key, ctx)
  }

  async set(key, data, ctx) {
    await super.set(key, data, ctx)
    if (this.forceFallback && ctx.kind === 'APP_PAGE' && !ctx.isFallback) {
      console.log('Stored upgraded ISR entry', key)
    }
  }
}
