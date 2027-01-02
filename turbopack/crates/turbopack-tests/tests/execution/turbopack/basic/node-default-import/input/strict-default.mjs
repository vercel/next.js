import lib from './cjs-with-default/index.js'
import barrel from './barrel/index.js'

export { default as reexported } from './cjs-with-default/index.js'

export const imported = lib
export const { color } = lib
export const throughBarrel = barrel
export const loadDefault = async () =>
  (await import('./cjs-with-default/index.js')).default
