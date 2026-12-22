module.exports = async function () {
  const imported = await this.importModule(
    this.resourcePath.replace(/\.importer$/, '.entry.js')
  )
  return `export default ${JSON.stringify(imported.default)}`
}
