/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    turbopackModuleFederation: {
      shared: {
        'federation-fixture-local-value': { import: './fallback.js' },
        'shared-value': { import: './fallback.js', version: '1.2.0' },
        'pair/item': { import: './fallback.js' },
        pair_item: { import: './other-fallback.js' },
      },
    },
  },
}
