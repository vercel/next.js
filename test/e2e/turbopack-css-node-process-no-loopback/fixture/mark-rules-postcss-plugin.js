// Adds a custom property to every rule, so the test can tell that PostCSS ran.
module.exports = () => ({
  postcssPlugin: 'mark-rules-postcss-plugin',
  Once(root) {
    root.walkRules((rule) => {
      rule.append({ prop: '--postcss-ran', value: 'yes' })
    })
  },
})
module.exports.postcss = true
