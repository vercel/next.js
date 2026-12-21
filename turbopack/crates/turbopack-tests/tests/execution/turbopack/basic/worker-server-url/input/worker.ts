// Worker source that must not be emitted as a static URL asset on non-client targets.
self.onmessage = () => self.postMessage('pong')
