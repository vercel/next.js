module.exports = function (source) {
  const { outputPath } = this.getOptions()
  this.emitFile(`${outputPath}/emitted.txt`, source)
  return `export default ${JSON.stringify(source.trim())}`
}
