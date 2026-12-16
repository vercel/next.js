import './unused.module.css'
import { readCssChunks } from '../../../__helpers__/css.js'

it('keeps unused local CSS Modules when unused-import removal is disabled', () => {
  const css = readCssChunks(import.meta.url).join('\n')
  expect(css).toContain('--keep-unused-css-module: 1')
})
