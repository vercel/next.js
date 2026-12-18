import { sccPing } from './scc-a'
import { targetFromScc } from './scc-target'

export function fromC() {
  return sccPing() + ':' + targetFromScc()
}
