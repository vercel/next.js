/** @type {import('next').NextConfig} */
module.exports = {
  // A stable build ID makes the output of builds comparable.
  generateBuildId: () => 'test-build-id',
  experimental: {
    clearAfterBuild: true,
  },
}
