const format =
  'oxfmt --write --with-node-modules --no-error-on-unmatched-pattern'

module.exports = {
  '*.{js,jsx,mjs,ts,tsx,mts,mdx}': [
    format,
    'eslint --config eslint.config.mjs --fix',
  ],
  '*.{json,md,css,html,yml,yaml,scss}': [format],
  '*.rs': ['rustfmt --edition 2024 --'],
}
