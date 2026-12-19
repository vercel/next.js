function plugin() {
  return {
    postcssPlugin: 'cjs-postcss-no-options',
    Declaration: {
      '-cjs-no-options'(decl) {
        decl.prop = 'color'
      },
    },
  }
}
plugin.postcss = true

function alternate() {
  return {
    postcssPlugin: 'cjs-postcss-no-options-alternate',
    Declaration: {
      '-cjs-no-options'(decl) {
        decl.prop = 'background-color'
      },
    },
  }
}
alternate.postcss = true

module.exports = plugin
module.exports.default = alternate
