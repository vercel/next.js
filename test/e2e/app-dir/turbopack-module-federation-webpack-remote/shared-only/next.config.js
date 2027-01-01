/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    turbopackModuleFederation: {
      shared: {
        'federation-fixture-local-value': { import: './fallback.js' },
        'pair/item': { import: './fallback.js' },
        pair_item: { import: './other-fallback.js' },
      },
    },
  },
}
