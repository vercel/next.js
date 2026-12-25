/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    turbopackChunking: {
      // Keep the small chunk shared by both fixture routes separate from
      // their route-specific chunks.
      minChunkSize: 0,
      maxChunkCountPerGroup: 0,
    },
  },
}
