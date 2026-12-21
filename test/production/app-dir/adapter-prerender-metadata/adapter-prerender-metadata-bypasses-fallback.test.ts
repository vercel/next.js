import { describePrerenderBypassCapabilities } from '../adapter-prerender-metadata-bypasses.util'

describePrerenderBypassCapabilities(__dirname, [
  { mode: 'empty', bots: false, methods: false },
  { mode: 'disabled', bots: false, methods: false },
])
