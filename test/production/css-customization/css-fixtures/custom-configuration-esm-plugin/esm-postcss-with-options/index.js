export default function plugin(options) {
  return {
    postcssPlugin: 'esm-postcss-with-options',
    Declaration: {
      '-esm-with-options'(decl) {
        decl.prop = options.prop
      },
    },
  }
}
plugin.postcss = true
