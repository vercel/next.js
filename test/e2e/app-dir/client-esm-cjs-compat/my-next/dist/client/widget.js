'use client'
const React = require('react')
function MyNextWidget() {
  return React.createElement('span', { id: 'my-next-widget' }, 'my-next-cjs-widget')
}
module.exports = { MyNextWidget }
