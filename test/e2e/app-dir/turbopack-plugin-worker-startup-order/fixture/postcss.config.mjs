import { fileURLToPath } from 'node:url'

export default {
  plugins: {
    [fileURLToPath(new URL('./mark-postcss.cjs', import.meta.url))]: {},
  },
}
