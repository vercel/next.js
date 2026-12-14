const path = require('path')

module.exports = function () {
  const query =
    typeof this.query === 'string' ? this.query : JSON.stringify(this.query)
  const directory = path.basename(path.dirname(this.resourcePath))
  return `export default ${JSON.stringify(
    `${query} in ${directory}${this.resourceQuery}${this.resourceFragment}`
  )}`
}
