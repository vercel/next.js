// A local export next to re-exports. Without following re-exports there is no facade, so this
// module registers each export itself, reading the re-exported ones off `module.js`'s namespace.
export const local = 'local'

export { constant, live, setLive } from './module.js'
