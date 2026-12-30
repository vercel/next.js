module.exports = function (source) {
  const { outputPath } = this.getOptions()
  this.emitFile(`${outputPath}/imported-shared.txt`, source)
  return `export default ${JSON.stringify(source.trim())}`
}
