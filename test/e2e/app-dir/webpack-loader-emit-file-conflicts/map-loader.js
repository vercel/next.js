const path = require('path')

module.exports = function () {
  const { outputPath } = this.getOptions()
  const name = path.basename(this.resourcePath)
  this.emitFile(
    `${outputPath}/same-map.js`,
    'console.log("same");\n',
    name.startsWith('unmapped')
      ? undefined
      : {
          version: 3,
          sources: [name],
          sourcesContent: ['console.log("same");\n'],
          names: [],
          mappings: 'AAAA',
        }
  )
  return 'export default "map"'
}
