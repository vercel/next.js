/** @type {import('next').NextConfig} */
module.exports = {
  output: 'standalone',
  compress: false,
  env: {
    // Pushes the serialized config past 128 KiB, the Linux limit for a single
    // environment string (MAX_ARG_STRLEN).
    LARGE_CONFIG_VALUE: 'x'.repeat(200 * 1024),
  },
}
