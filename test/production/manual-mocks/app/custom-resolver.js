module.exports = (request, options) => {
  if (request === 'custom-package') {
    return require.resolve('./custom-package')
  }
  return options.defaultResolver(request, options)
}
