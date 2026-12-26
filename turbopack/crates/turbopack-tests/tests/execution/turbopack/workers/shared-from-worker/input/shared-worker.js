import { dep } from './dep.js'

self.onconnect = (event) => event.ports[0].postMessage(dep)
