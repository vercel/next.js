// The import only works when the worker is bundled as a worker entry
import { message } from './message.js'

self.postMessage(message)
