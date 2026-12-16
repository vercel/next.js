import { featureA, incCounter } from './utils'
export const resultA = () => ({ ...featureA(), count: incCounter(5) })
