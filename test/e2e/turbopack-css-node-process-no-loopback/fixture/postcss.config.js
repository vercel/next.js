// A PostCSS config makes Turbopack run the CSS through its Node.js side process
// (`PostCssTransformedAsset`), which is the code path under test.
module.exports = { plugins: [require('./mark-rules-postcss-plugin')] }
