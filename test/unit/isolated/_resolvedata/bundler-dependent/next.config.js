module.exports = () => ({
  distDir: process.env.TURBOPACK ? '.next-turbo' : '.next-webpack',
})
