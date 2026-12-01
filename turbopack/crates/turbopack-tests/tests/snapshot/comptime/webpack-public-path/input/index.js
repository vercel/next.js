const read = __webpack_public_path__
const type = typeof __webpack_public_path__
__webpack_public_path__ = '/assigned/'
__webpack_public_path__ += 'compound/'
const shorthand = { __webpack_public_path__ }

function local(__webpack_public_path__) {
  return __webpack_public_path__
}

;({ __webpack_public_path__ } = {
  __webpack_public_path__: '/object-shorthand/',
})
;({ __webpack_public_path__ = '/object-default/' } = {})
;[__webpack_public_path__] = ['/array/']
;({ key: __webpack_public_path__ } = { key: '/object-key/' })

console.log(read, type, shorthand, local('/local/'))
