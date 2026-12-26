const path = require('path')

module.exports = function (source) {
  const base = path.basename(this.resourcePath, '.template')
  const name = `${base}.txt`
  const mapName = `${base}.map`
  this.emitFile(`loader-output/${name}`, source)
  this.emitFile(`loader-output/${mapName}`, `map:${source}`)
  this.emitFile(`loader-output/${name}.excluded`, 'excluded-content\n')
  const dir = this.getOptions().development
    ? '.next/dev/server/loader-output'
    : '.next/server/chunks/loader-output'
  const output = `${dir}/${name}`
  const mapOutput = `${dir}/${mapName}`
  return `
    module.exports = function readEmittedFile() {
      const fs = require('fs')
      const path = require('path')
      return (
        fs.readFileSync(path.join(process.cwd(), ${JSON.stringify(output)}), 'utf8') +
        fs.readFileSync(path.join(process.cwd(), ${JSON.stringify(mapOutput)}), 'utf8')
      )
    }
  `
}
