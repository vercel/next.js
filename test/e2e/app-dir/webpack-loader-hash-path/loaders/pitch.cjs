module.exports = function () {
  throw new Error('The forwarding loader must only run its pitch')
}

// remainingRequest escapes the `#` in the loader and resource paths with NUL.
module.exports.pitch = function (remainingRequest) {
  return `module.exports = require(${JSON.stringify(`!!${remainingRequest}`)}).default`
}
