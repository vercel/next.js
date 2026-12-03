module.exports = function () {
  throw new Error(`Loader ran on generated code: ${this.resourcePath}`)
}
