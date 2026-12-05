/**
 * @type {import('next').NextConfig}
 */
module.exports = {
  turbopack: {
    root: process.env.TEST_TURBOPACK_ROOT || undefined,
  },
}
