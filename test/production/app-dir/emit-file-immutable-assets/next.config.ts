import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  deploymentId: 'test-deployment-id',
  adapterPath: require.resolve('./my-adapter.mjs'),
  turbopack: {
    rules: {
      '*.emit': [
        {
          condition: 'browser',
          loaders: [
            {
              loader: './loader.js',
              options: { outputPath: 'static/media' },
            },
          ],
          as: '*.js',
        },
        {
          condition: 'node',
          loaders: [
            {
              loader: './loader.js',
              options: { outputPath: '../../static/media' },
            },
          ],
          as: '*.js',
        },
      ],
    },
  },
}

export default nextConfig
