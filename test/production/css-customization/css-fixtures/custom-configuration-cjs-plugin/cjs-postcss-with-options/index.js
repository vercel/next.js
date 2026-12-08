function plugin(options) {
  return {
    postcssPlugin: 'cjs-postcss-with-options',
    Declaration: {
      '-cjs-with-options'(decl) {
        decl.prop = options.prop
      },
    },
  }
}
plugin.postcss = true

function alternate() {
  return {
    postcssPlugin: 'cjs-postcss-with-options-alternate',
    Declaration: {
      '-cjs-with-options'(decl) {
        decl.prop = 'min-width'
      },
    },
  }
}
alternate.postcss = true

module.exports = plugin
module.exports.default = alternate
