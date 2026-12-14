const format = 'node scripts/format.mjs --write --staged'

module.exports = {
  '*.{js,jsx,mjs,ts,tsx,mts,mdx}': [
    format,
    'eslint --config eslint.config.mjs --fix',
  ],
  '*.{json,md,css,html,yml,yaml,scss}': [format],
  '*.rs': ['rustfmt --edition 2024 --'],
}
