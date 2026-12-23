const SharedClass = require('federation-shared-class')
const marked = require('federation-shared-marked')
const esm = require('federation-shared-esm')

const before = esm.value
esm.update()
const after = esm.value
esm.reset()

exports.message = [
  new SharedClass().message,
  marked.self() === marked ? marked.default : 'wrapped marked export',
  `${esm.default}:${before}:${after}`,
].join(' | ')
