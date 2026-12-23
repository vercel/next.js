module.exports = ({ marker }) => ({
  name: 'next-host-federation-plugin',
  beforeRequest(args) {
    globalThis.__federationPluginMarker = marker
    if (
      args.id.startsWith('factoryCatalog/') ||
      args.id.startsWith('__turbopack_remote_')
    ) {
      ;(globalThis.__factoryLookups ??= []).push(args.id)
    }
    return args
  },
  onLoad({ id, exposeModule, exposeModuleFactory }) {
    if (id.startsWith('factoryCatalog/')) {
      ;(globalThis.__factoryPayloads ??= []).push({
        id,
        module: exposeModule !== undefined,
        factory: typeof exposeModuleFactory === 'function',
      })
    }
  },
  errorLoadRemote({ id, lifecycle }) {
    if (lifecycle !== 'onLoad' || !id.startsWith('factoryCatalog/')) return
    if (id.endsWith('/recovered-object')) return { message: 'recovered object' }
    if (id.endsWith('/recovered-callable')) {
      return Object.assign(
        () => {
          throw new Error('Recovered callable was incorrectly invoked')
        },
        { message: 'recovered callable' }
      )
    }
    if (id.endsWith('/recovered-empty')) return null
  },
})
