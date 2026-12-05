module.exports = {
  async: async (request, options) => {
    if (request === 'async-package') {
      return '/async/resolved'
    }
    return options.defaultResolver(request, options)
  },
}
