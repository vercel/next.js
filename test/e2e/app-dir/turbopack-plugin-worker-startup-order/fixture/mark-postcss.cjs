module.exports = () => ({
  postcssPlugin: 'mark-postcss',
  Once(root) {
    root.walkRules((rule) =>
      rule.append({ prop: '--postcss-ran', value: 'yes' })
    )
  },
})
