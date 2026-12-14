export function readCurrentTime() {
  return new Date().toISOString()
}

// Like a carousel library's React wrapper that creates its instance during render.
export function BlockingWidget() {
  return readCurrentTime()
}

export function runCallback(callback) {
  return callback()
}

export function runAsyncCallback(callback) {
  return new Promise((resolve, reject) => {
    queueMicrotask(() => {
      try {
        resolve(callback())
      } catch (error) {
        reject(error)
      }
    })
  })
}

export function readCurrentTimeInMicrotask() {
  return runAsyncCallback(readCurrentTime)
}

export const queueCallback = queueMicrotask
