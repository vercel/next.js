module.exports = class ProducerShared {
  message = 'CommonJS shared by the expose-only producer'

  static self() {
    return module.exports
  }
}
