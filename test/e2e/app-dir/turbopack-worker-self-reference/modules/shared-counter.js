// A SharedWorker that counts connections and broadcasts the count to every
// connected creator. Both creators seeing 2 means they share the same instance.
import { sharedValue } from '../app/shared'

const ports = []

self.onconnect = (event) => {
  const port = event.ports[0]
  ports.push(port)
  port.start()
  for (const connectedPort of ports) {
    connectedPort.postMessage(`${sharedValue}:${ports.length}`)
  }
}
