// Programmatic production server: `next({ dev: false })`.
const http = require('http')
const next = require('next')

const port = Number(process.env.PORT)
// A custom server selects the bundler of the build explicitly; the test passes
// it in `CUSTOM_SERVER_BUNDLER`.
const app = next({
  dev: false,
  dir: __dirname,
  ...(process.env.CUSTOM_SERVER_BUNDLER === 'webpack'
    ? { webpack: true }
    : { turbopack: true }),
})
const handle = app.getRequestHandler()

app.prepare().then(() => {
  http
    .createServer((req, res) => handle(req, res))
    .listen(port, () => {
      console.log(`custom server ready on ${port}`)
    })
})
