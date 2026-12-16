import styles from './used.module.css'
import './local-bare.module.css'
import unused from './local-binding.module.css'
import './global-effect.module.css'
import './imports-global.module.css'
import './composes-global.module.css'
import './composes-local.module.css'
import { readCssChunks } from '../../../__helpers__/css.js'

it('drops only CSS Modules with no used exports or global effects', () => {
  const chunks = readCssChunks(import.meta.url)
  const css = chunks.join('\n')

  expect(styles.used).toMatch(/^[\w-]+_used$/)
  expect(css).toContain(`.${styles.used} {`)
  expect(css).not.toContain('_unused-bare')
  expect(css).not.toContain('_unused-binding')
  expect(css).not.toContain('_unused-composition')
  expect(css).not.toContain('_unused-composed')
  expect(css).toContain('--css-module-global-effect: 1')
  expect(css).toContain('--css-module-composed-global-effect: 1')
  expect(css).toContain('_composition')

  const importingChunk = chunks.find((chunk) => chunk.includes('_has-import'))
  expect(importingChunk).toBeDefined()
  expect(importingChunk).toContain('--css-module-imported-global-effect: 1')
  expect(
    importingChunk.indexOf('--css-module-imported-global-effect')
  ).toBeLessThan(importingChunk.indexOf('_has-import'))
})
