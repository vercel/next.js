module.exports = {
  webpack(config, { dev, isServer }) {
    console.log(
      `__CACHE_UNAFFECTED__ dev=${dev} isServer=${isServer} value=${config.experiments.cacheUnaffected}`
    )
    return config
  },
}
