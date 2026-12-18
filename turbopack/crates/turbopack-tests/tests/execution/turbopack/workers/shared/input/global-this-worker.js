// The import only works when the worker is bundled as a worker entry
import { message } from './message.js'

self.onconnect = (e) => e.ports[0].postMessage(message)
