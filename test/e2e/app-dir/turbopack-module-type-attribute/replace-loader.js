module.exports = function replaceLoader(source) {
  return source.replace('PLACEHOLDER', 'replaced by the loader')
}
