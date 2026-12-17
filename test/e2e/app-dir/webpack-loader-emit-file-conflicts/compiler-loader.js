module.exports = function (source) {
  const { outputPath, serverOutputPath } = this.getOptions()
  const content = source.includes('per-compiler') ? String(this.target) : 'same'
  const targetDir = source.includes('non-static')
    ? serverOutputPath
    : outputPath
  this.emitFile(`${targetDir}/compiler.txt`, content)
  return 'export default "compiler"'
}
