import { featureB, readCounter } from './utils'
export const resultB = () => ({ ...featureB(), count: readCounter() })
