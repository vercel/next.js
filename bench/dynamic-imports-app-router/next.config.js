/** @type {import('next').NextConfig} */
module.exports = {
  typescript: {
    // This benchmark measures the bundler, so skip type checking.
    ignoreBuildErrors: true,
  },
  experimental: {
    // Set TURBO_CACHE=0 to measure builds without the persistent cache.
    ...(process.env.TURBO_CACHE === '0'
      ? {
          turbopackFileSystemCacheForBuild: false,
          turbopackFileSystemCacheForDev: false,
        }
      : {}),
    // Pick the async chunking modes to compare, e.g.
    // ASYNC_CHUNKING=flat SERVER_ASYNC_CHUNKING=single next build
    turbopackChunking: {
      ...(process.env.ASYNC_CHUNKING
        ? { asyncChunkingMode: process.env.ASYNC_CHUNKING }
        : {}),
      ...(process.env.SERVER_ASYNC_CHUNKING
        ? { serverAsyncChunkingMode: process.env.SERVER_ASYNC_CHUNKING }
        : {}),
    },
  },
}
