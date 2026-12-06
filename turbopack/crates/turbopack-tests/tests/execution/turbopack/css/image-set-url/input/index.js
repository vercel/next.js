import './style.css'
import { readCssChunks } from '../../../__helpers__/css.js'

// The declarations of the first rule for `selector`.
function declarations(css, selector) {
  const start = css.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

// The execution harness emits static assets to `output/static/`, next to the CSS chunks. Inside
// `image-set()` the URL can be printed either as `url("...")` or as a plain string.
const ASSET_URL = /"static\/image\.[\w-]+\.png"/g

function expectRewritten(selector, count) {
  const css = readCssChunks(import.meta.url).join('\n')
  const decls = declarations(css, selector)
  expect(decls).toContain('image-set(')
  expect(decls.match(ASSET_URL)).toHaveLength(count)
  expect(decls).not.toMatch(/"(\.\/)?image\.png"|url\((\.\/)?image\.png\)/)
}

it('rewrites url() references inside image-set() to the emitted asset', () => {
  expectRewritten('.image-set-url', 1)
})

it('rewrites string references inside image-set() to the emitted asset', () => {
  expectRewritten('.image-set-string', 2)
})

it('rewrites url() references inside -webkit-image-set() to the emitted asset', () => {
  expectRewritten('.webkit-image-set', 1)
})
