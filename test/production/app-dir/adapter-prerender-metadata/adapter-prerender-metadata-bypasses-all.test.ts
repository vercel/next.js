import { describePrerenderBypassCapabilities } from '../adapter-prerender-metadata-bypasses.util'

describePrerenderBypassCapabilities(__dirname, [
  { mode: 'both', bots: true, methods: true },
])
