module.exports = function () {
  throw new Error(
    `Unexpected loader for generated module: ${this.resourcePath}`
  )
}
