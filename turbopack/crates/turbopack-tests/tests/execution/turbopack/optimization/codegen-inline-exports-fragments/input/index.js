import { read, set, value } from './barrel'
import * as state from './barrel'
import { read as readThroughStar } from './star'
import * as forwardedState from './star'

it('preserves live bindings through named and namespace reexports', () => {
  set(42)
  expect([
    value,
    read(),
    state.value,
    readThroughStar(),
    forwardedState.value,
  ]).toEqual([42, 42, 42, 42, 42])
})
