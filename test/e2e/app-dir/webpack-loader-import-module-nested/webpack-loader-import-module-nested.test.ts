import os from 'os'
import { nextTestSetup } from 'e2e-utils'

const COUNT = Math.max(32, os.cpus().length * 2)

const files: Record<string, string> = {
  'app/layout.js': `
export default function Root({ children }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  )
}
`,
  'app/page.js': `
import values from '../generated/all'

export default function Page() {
  return <p id="values">{values.join(',')}</p>
}
`,
  'next.config.js': `
const path = require('path')

/** @type {import('next').NextConfig} */
module.exports = {
  turbopack: {
    rules: {
      '*.outer.js': {
        loaders: [require.resolve('./loaders/outer.cjs')],
        as: '*.js',
      },
      '*.middle.js': {
        loaders: [require.resolve('./loaders/middle.cjs')],
        as: '*.js',
      },
      '*.data': {
        loaders: [require.resolve('./loaders/inner.cjs')],
        as: '*.js',
      },
    },
  },
  webpack(config) {
    config.module.rules.push(
      {
        test: /\\.outer\\.js$/,
        use: path.resolve(__dirname, 'loaders/outer.cjs'),
      },
      {
        test: /\\.middle\\.js$/,
        use: path.resolve(__dirname, 'loaders/middle.cjs'),
      },
      {
        test: /\\.data$/,
        use: path.resolve(__dirname, 'loaders/inner.cjs'),
      }
    )
    return config
  },
}
`,
  'loaders/outer.cjs': `
module.exports = async function () {
  const id = this.resourcePath.match(/(\\d+)\\.outer\\.js$/)[1]
  const { value } = await this.importModule('./' + id + '.bridge.js')
  return 'export default ' + JSON.stringify(value)
}
`,
  'loaders/middle.cjs': `
module.exports = async function () {
  const id = this.resourcePath.match(/(\\d+)\\.middle\\.js$/)[1]
  const { value } = await this.importModule('./' + id + '.data-bridge.js')
  return 'export default ' + JSON.stringify('nested:' + value)
}
`,
  'loaders/inner.cjs': `
module.exports = function (source) {
  return 'export default ' + JSON.stringify(source.trim())
}
`,
}

const ids = Array.from({ length: COUNT }, (_, id) => id)
for (const id of ids) {
  files[`generated/${id}.outer.js`] = ''
  files[`generated/${id}.bridge.js`] =
    `import value from './${id}.middle.js'\nexport { value }\n`
  files[`generated/${id}.middle.js`] = ''
  files[`generated/${id}.data-bridge.js`] =
    `import data from './${id}.data'\nexport const value = data\n`
  files[`generated/${id}.data`] = `value-${id}`
}
files['generated/all.js'] =
  `${ids.map((id) => `import v${id} from './${id}.outer.js'`).join('\n')}\n` +
  `export default [${ids.map((id) => `v${id}`).join(', ')}]\n`

describe('webpack-loader-import-module-nested', () => {
  const { next } = nextTestSetup({
    files,
  })

  it('should complete concurrent and multi-level nested this.importModule() loaders without hanging', async () => {
    const $ = await next.render$('/')
    const expected = ids.map((id) => `nested:value-${id}`).join(',')
    expect($('#values').text()).toBe(expected)
  })
})
