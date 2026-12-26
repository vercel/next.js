export default function plugin() {
  return {
    postcssPlugin: 'esm-postcss-no-options',
    Declaration: {
      '-esm-no-options'(decl) {
        decl.prop = 'color'
      },
    },
  }
}
plugin.postcss = true
