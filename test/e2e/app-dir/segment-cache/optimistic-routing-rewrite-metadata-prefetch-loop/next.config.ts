import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  async rewrites() {
    return {
      // Localized pathnames, the way i18n proxies do them. The rewritten URL
      // renders the same page as its siblings, but with a different param
      // value than the one in the URL.
      beforeFiles: [{ source: '/de/warenkorb', destination: '/de/cart' }],
      afterFiles: [],
      fallback: [],
    }
  },
}

export default nextConfig
