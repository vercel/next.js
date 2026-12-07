import construct from '@babel/runtime/helpers/construct'

export function readCurrentTime() {
  // Babel can emit this helper for a constructor call with spread arguments.
  return construct(Date, []).toISOString()
}

// Like a carousel library's React wrapper that creates its instance during render.
export function BlockingWidget() {
  return readCurrentTime()
}
