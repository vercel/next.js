/** @type {import('next').NextConfig} */
module.exports = {
  productionBrowserSourceMaps: true,
  async headers() {
    // Don't let a later redirect reuse the delayed actions' loopback
    // connections just as the local server closes them for idling.
    if (process.env.NEXT_TEST_MODE !== 'start') return []
    return [
      {
        source: '/delayed-action/:path*',
        headers: [{ key: 'Connection', value: 'close' }],
      },
    ]
  },
  logging: {
    fetches: {},
  },
  experimental: {
    serverActions: { bodySizeLimit: '2mb' },
  },
}
