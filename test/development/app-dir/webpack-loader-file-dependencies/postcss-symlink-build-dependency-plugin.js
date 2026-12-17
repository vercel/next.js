const fs = require('node:fs')
const path = require('node:path')

const dependencyLink = path.join(
  __dirname,
  'utils',
  'postcss-symlink-build-dependency-link.txt'
)

module.exports = () => ({
  postcssPlugin: 'postcss-symlink-build-dependency',
  Once(root, { result }) {
    if (
      !result.opts.from ||
      path.basename(result.opts.from) !== 'postcss-symlink.css'
    ) {
      return
    }
    result.messages.push({
      type: 'build-dependency',
      file: dependencyLink,
    })
    const value = fs.readFileSync(dependencyLink, 'utf8').trim()
    root.walkDecls((declaration) => {
      declaration.value = declaration.value.replace(
        '__POSTCSS_SYMLINK_BUILD_DEPENDENCY__',
        value
      )
    })
  },
})

module.exports.postcss = true
