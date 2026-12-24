import { fileURLToPath } from 'node:url'

export default {
  adapterPath: fileURLToPath(new URL('./my-adapter.mjs', import.meta.url)),
}
