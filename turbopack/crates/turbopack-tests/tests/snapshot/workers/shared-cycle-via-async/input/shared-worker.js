self.onconnect = async (event) => {
  const { connect } = await import('./connect.js')
  connect()
  event.ports[0].postMessage('connected')
}
