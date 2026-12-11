export const greeting = 'hello'

self.onconnect = (event) => event.ports[0].postMessage(greeting)
