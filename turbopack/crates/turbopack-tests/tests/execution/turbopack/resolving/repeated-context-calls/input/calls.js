export default {
  context: require.context('./dir', false, /\.js$/).keys(),
  glob: Object.keys(import.meta.glob('./dir/*.js', { eager: true })),
}
