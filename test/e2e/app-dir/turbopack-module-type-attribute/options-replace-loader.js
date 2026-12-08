// Replaces PLACEHOLDER with the `replace` loader option.
module.exports = function optionsReplaceLoader(source) {
  const { replace } = this.getOptions()
  return source.replace('PLACEHOLDER', replace)
}
