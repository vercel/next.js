import { useLeafB, getLive, readK2 } from './mid'
export const runB = () => ({
  b: useLeafB(),
  live: getLive(),
  k2: readK2(),
})
