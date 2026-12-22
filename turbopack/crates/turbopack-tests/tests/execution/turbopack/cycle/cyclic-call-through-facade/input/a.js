export { x as reexported } from './d.js'
import { readD } from './b.js'

export function aReadD() {
  return readD()
}
