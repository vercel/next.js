const state = []
export const initialization = state.push('ready')

export function readState() {
  return state[0]
}
