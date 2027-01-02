if (process.env.NEXT_CHECK_NOISY_CONFIG) {
  console.log('printed by the config')
  process.stdout.write('written by the config\n')
}

/** @type {import('next').NextConfig} */
module.exports = {
  cacheComponents: true,
  async rewrites() {
    return [
      { source: '/rewritten', destination: '/throws' },
      { source: '/post/:slug', destination: '/blog/:slug' },
    ]
  },
  async redirects() {
    return [{ source: '/moved', destination: '/streaming', permanent: false }]
  },
}
