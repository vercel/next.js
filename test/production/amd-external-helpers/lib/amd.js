/* eslint-disable no-undef */
;(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define(['exports'], function (exports) {
      factory(root, exports)
    })
  } else {
    factory(root, exports)
  }
})(this, function (root, lib) {
  lib.typeOf = function (value) {
    if (typeof value === 'symbol') {
      return 'symbol'
    }
    return typeof value
  }
})
