const path = require('path')

module.exports = function () {
  const query =
    typeof this.query === 'string' ? this.query : JSON.stringify(this.query)
  const directory = path.basename(path.dirname(this.resourcePath))
  const expectedUserRequest =
    this.resourcePath + this.resourceQuery + this.resourceFragment
  if (
    !path.isAbsolute(this._module.userRequest) ||
    this._module.userRequest !== expectedUserRequest
  ) {
    throw new Error(
      `Expected absolute _module.userRequest ${expectedUserRequest}, got ${this._module.userRequest}`
    )
  }
  return `export default ${JSON.stringify(
    `${query} in ${directory}${this.resourceQuery}${this.resourceFragment}`
  )}`
}
