'use strict'

__turbopack_export_value__(
  (globalThis.__exportValueProxyLog.push('evaluate'),
  new Proxy(
    { a: 'proxy' },
    {
      ownKeys(target) {
        globalThis.__exportValueProxyLog.push('ownKeys')
        return Reflect.ownKeys(target)
      },
    }
  ))
)
