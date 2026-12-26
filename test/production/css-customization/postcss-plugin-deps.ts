// PostCSS plugins referenced by the `.postcssrc.json` / `postcss.config.js`
// files under `css-fixtures/` must be resolvable from the isolated test
// install. The original integration test relied on these being hoisted in the
// monorepo root, but the isolated next install only sees declared deps.
export const postcssPluginDeps = {
  pixrem: '5.0.0',
  'postcss-pseudoelements': '5.0.0',
  'postcss-short-size': '4.0.0',
  'postcss-trolling': '0.1.7',
}
