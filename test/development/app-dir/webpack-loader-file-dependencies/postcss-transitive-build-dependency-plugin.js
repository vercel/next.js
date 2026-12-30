const fs = require('node:fs')
const path = require('node:path')

const entryModule = path.join(__dirname, 'tracking', 'postcss-transitive.mjs')
const transitiveValueFile = path.join(
  __dirname,
  'tracking',
  'postcss-transitive-value.js'
)

module.exports = () => ({
  postcssPlugin: 'postcss-transitive-build-dependency',
  Once(root, { result }) {
    if (
      !result.opts.from ||
      path.basename(result.opts.from) !== 'postcss-transitive.css'
    ) {
      return
    }
    result.messages.push({
      type: 'build-dependency',
      file: entryModule,
    })
    const value = fs
      .readFileSync(transitiveValueFile, 'utf8')
      .match(/'([^']+)'/)[1]
    root.walkDecls((declaration) => {
      declaration.value = declaration.value.replace(
        '__POSTCSS_TRANSITIVE_BUILD_DEPENDENCY__',
        value
      )
    })
  },
})

module.exports.postcss = true
