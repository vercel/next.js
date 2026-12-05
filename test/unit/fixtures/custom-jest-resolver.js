module.exports = (request, options) => {
  if (request === 'custom-package') {
    return '/custom/resolved'
  }
  return options.defaultResolver(request, options)
}
