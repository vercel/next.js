const { createServer } = require('node:http')
const { once } = require('node:events')
const { initialize } = require('next/dist/server/lib/router-server')

async function main() {
  const hostname = '127.0.0.1'
  const router = createServer()
  router.listen(0, hostname)
  await once(router, 'listening')
  const { port } = router.address()
  const { requestHandler, server } = await initialize({
    dir: process.cwd(),
    dev: true,
    port,
    hostname,
    server: router,
  })
  router.on('request', requestHandler)

  // Exercise the same render entrypoint as an internal request: no outer
  // router to look up the filesystem match or attach invokeOutput.
  const render = createServer(server.getRequestHandler())
  render.listen(0, hostname)
  await once(render, 'listening')
  console.log(`Listening: ${port}, ${render.address().port}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
