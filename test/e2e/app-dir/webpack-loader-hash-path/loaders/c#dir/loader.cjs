module.exports = function () {
  return `export default ${JSON.stringify(this.query === '' ? 'no-query' : this.query)}`
}
