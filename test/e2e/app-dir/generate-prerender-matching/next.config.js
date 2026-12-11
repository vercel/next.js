/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  cacheComponents: true,
  // The fixture adapter records build metadata for local assertions. Hosted
  // builds need the platform's adapter when provided, or its legacy builder.
  adapterPath:
    process.env.NEXT_ADAPTER_PATH ??
    (process.env.NEXT_ENABLE_ADAPTER !== '0'
      ? require.resolve('./my-adapter.mjs')
      : undefined),
}

module.exports = nextConfig
