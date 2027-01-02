let state = 0

export const annotated = /*#__NO_SIDE_EFFECTS__*/ function () {
  state++
}

const exportedLater = /*@__NO_SIDE_EFFECTS__*/ function () {
  state++
}
export { exportedLater }

/*#__NO_SIDE_EFFECTS__*/
export default function () {
  state++
}

export /*#__NO_SIDE_EFFECTS__*/ function annotatedDeclaration() {
  state++
}

/*#__NO_SIDE_EFFECTS__*/
export function annotatedBeforeExport() {
  state++
}

/*@__NO_SIDE_EFFECTS__*/
export const annotatedExportedVariable = () => {
  state++
}

export /*#__NO_SIDE_EFFECTS__*/ const annotatedVariableDeclaration = () => {
  state++
}

export const destructurable = /*#__NO_SIDE_EFFECTS__*/ Object.assign(() => {}, {
  effect(callback) {
    callback()
  },
  *[Symbol.iterator]() {
    yield this.effect
  },
})

export function unannotated() {
  state++
}

export const factory = /*#__NO_SIDE_EFFECTS__*/ function (
  eventsOrStrings,
  events = eventsOrStrings
) {
  function effect() {
    events.push('called')
  }
  effect.authorize = function () {
    if (this !== effect) throw new Error('lost receiver')
    throw new Error('denied')
  }
  return effect
}

export function getState() {
  return state
}
