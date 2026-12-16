import def, { useLeafA, bumpLive, readK1 } from './mid'
export const runA = () => ({
  a: useLeafA(),
  live: bumpLive(),
  k1: readK1(),
  def: def(),
})
