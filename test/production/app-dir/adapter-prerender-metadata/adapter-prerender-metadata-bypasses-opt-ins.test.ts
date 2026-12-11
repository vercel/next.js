import { describePrerenderBypassCapabilities } from '../adapter-prerender-metadata-bypasses.util'

describePrerenderBypassCapabilities(__dirname, [
  { mode: 'bots', bots: true, methods: false },
  { mode: 'methods', bots: false, methods: true },
])
