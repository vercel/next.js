const Module = require('node:module')
const { basename } = require('node:path')

function observeInitialUpdates(project) {
  const clientHmrEvents = project.clientHmrEvents.bind(project)
  project.clientHmrEvents = function (chunk) {
    const subscription = clientHmrEvents(chunk)
    const next = subscription.next
    subscription.next = function (...args) {
      subscription.next = next
      const pending = next.apply(this, args)
      function report(type) {
        // Let the hot reloader process the original result first.
        setImmediate(() => {
          console.log(`[warm-cache-hmr] ${JSON.stringify({ chunk, type })}`)
        })
      }
      pending.then(
        (result) => report(result.done ? 'done' : result.value.value.type),
        () => report('error')
      )
      return pending
    }
    return subscription
  }
}

// Only instrument the project created by the dev server's hot reloader. The
// observer leaves the original iterator, results, and WebSocket frames intact.
const load = Module._load
Module._load = function (request, parent, isMain) {
  const swc = load.call(this, request, parent, isMain)
  if (
    request !== '../../build/swc' ||
    basename(parent?.filename ?? '') !== 'hot-reloader-turbopack.js'
  ) {
    return swc
  }
  return Object.create(swc, {
    getBindingsSync: {
      value() {
        const binding = swc.getBindingsSync()
        return {
          ...binding,
          turbo: {
            ...binding.turbo,
            async createProject(...args) {
              const result = await binding.turbo.createProject(...args)
              observeInitialUpdates(result.value)
              return result
            },
          },
        }
      },
    },
  })
}
