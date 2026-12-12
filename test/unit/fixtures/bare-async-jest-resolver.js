module.exports = async (request, options) => {
  if (request === 'bare-async-package') {
    return '/bare-async/resolved'
  }
  return options.defaultResolver(request, options)
}
