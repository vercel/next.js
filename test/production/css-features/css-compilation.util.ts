import type { NextConfig } from 'next'

/** Mirrors `test/production/css-customization/css-fixtures/next.config.js` merged into each fixture. */
export const cssFixturesNextConfigBase = {
  onDemandEntries: {
    maxInactiveAge: 1000 * 60 * 60,
  },
  productionBrowserSourceMaps: true,
} satisfies NextConfig
