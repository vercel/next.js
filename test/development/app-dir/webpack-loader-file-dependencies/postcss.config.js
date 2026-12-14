module.exports = {
  plugins: {
    [require.resolve('./postcss-symlink-build-dependency-plugin.js')]: {},
    [require.resolve('./postcss-transitive-build-dependency-plugin.js')]: {},
  },
}
