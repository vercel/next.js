import { greeting } from './shared-worker.js'

self.postMessage(greeting)
