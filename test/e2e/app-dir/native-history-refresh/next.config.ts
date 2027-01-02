import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  async rewrites() {
    return {
      beforeFiles: [
        {
          // With this query, the URL no longer renders the retained slot.
          source: '/native-history-refresh/retained/one',
          has: [{ type: 'query', key: 'value', value: 'unreachable' }],
          destination: '/native-history-refresh/retained/two',
        },
      ],
      afterFiles: [
        {
          source: '/native-history-refresh/rewritten-modal',
          destination: '/native-history-refresh/modal?rewritten=yes',
        },
        {
          source: '/native-history-refresh/rewritten-in-flight',
          destination: '/native-history-refresh/in-flight?rewritten=yes',
        },
      ],
      fallback: [],
    }
  },
}

export default nextConfig
