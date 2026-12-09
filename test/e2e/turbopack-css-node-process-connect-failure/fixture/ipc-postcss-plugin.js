module.exports = () => ({
  postcssPlugin: 'ipc-postcss-plugin',
  Once(root) {
    root.walkRules('.hello', (rule) => {
      rule.append({ prop: '--postcss-worker-ipc', value: 'working' })
    })
  },
})
module.exports.postcss = true
