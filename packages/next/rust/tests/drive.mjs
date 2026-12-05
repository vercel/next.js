// Drives a worker the way Next.js does, with Node's http client as the real client.
//
//   node drive.mjs <path to the worker executable>
//
// It starts the worker like NativeRouteManager (packages/next/src/server/lib/
// native-route.external.ts): a token in __NEXT_GO_TOKEN, the ready line on stdout, requests
// over a keep-alive http.Agent carrying the token and x-matched-path headers, and shutdown
// by closing stdin. It asserts every scenario, then prints the p50 latency of sequential
// keep-alive GETs. Any failed assertion exits non-zero.
//
// The executable is examples/hello.rs; its routes are what the scenarios request.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'

const executable = process.argv[2]
if (!executable) {
  console.error('usage: node drive.mjs <worker executable>')
  process.exit(2)
}
setTimeout(() => {
  console.error('drive.mjs timed out after 90 s')
  process.exit(1)
}, 90_000).unref()

const TOKEN_HEADER = 'x-next-internal-go-token'
const ROUTE_HEADER = 'x-matched-path'

// As in native-route-proxy.ts, a route ID goes out as its UTF-8 bytes, one per character.
const routeHeader = (route) => Buffer.from(route, 'utf8').toString('latin1')

/** Starts a worker and waits for its ready line, as NativeRouteManager.launch does. */
async function startWorker() {
  const token = randomBytes(32).toString('hex')
  const started = performance.now()
  const child = spawn(executable, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, __NEXT_GO_TOKEN: token },
  })
  const stderr = []
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  const exited = new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal }))
  )
  const port = await new Promise((resolve, reject) => {
    const marker = Buffer.from(`\x1eNEXT_GO_READY:${token}:`)
    let message = Buffer.alloc(0)
    const timeout = setTimeout(
      () => reject(new Error('worker did not become ready within 10 s')),
      10_000
    )
    child.once('exit', () =>
      reject(new Error('worker exited before readiness'))
    )
    child.stdout.on('data', (data) => {
      message = Buffer.concat([message, data])
      const index = message.indexOf(marker)
      if (index < 0) return
      assert.equal(index, 0, 'nothing is written before the ready line')
      const end = message.indexOf(10, marker.length)
      if (end < 0) return
      const announced = Number(message.subarray(marker.length, end).toString())
      assert.ok(
        Number.isInteger(announced) && announced > 0 && announced <= 65535,
        'a valid port'
      )
      assert.equal(message.length, end + 1, 'nothing follows the ready line')
      clearTimeout(timeout)
      resolve(announced)
    })
  })
  return {
    child,
    token,
    port,
    exited,
    readyMs: performance.now() - started,
    stderr: () => Buffer.concat(stderr).toString(),
  }
}

/** One request. Resolves with the response, or rejects with the transport error. */
function call(
  worker,
  agent,
  { method = 'GET', path, route, headers = {}, body, chunked }
) {
  const requestHeaders = {
    [TOKEN_HEADER]: worker.token,
    [ROUTE_HEADER]: routeHeader(route ?? path.split('?')[0]),
    ...headers,
  }
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (value === undefined) delete requestHeaders[name]
  }
  if (body !== undefined && !chunked)
    requestHeaders['content-length'] = Buffer.byteLength(body)
  if (body !== undefined && chunked)
    requestHeaders['transfer-encoding'] = 'chunked'
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: worker.port,
        method,
        path,
        headers: requestHeaders,
        agent,
      },
      (response) => {
        const parts = []
        response.on('data', (part) => parts.push(part))
        response.on('error', reject)
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(parts),
            text: () => Buffer.concat(parts).toString(),
            json: () => JSON.parse(Buffer.concat(parts).toString()),
            reused: request.reusedSocket,
          })
        )
      }
    )
    request.on('error', reject)
    if (body === undefined) request.end()
    else if (chunked) {
      // Node sends chunked when there is no content-length. Split the body so that the
      // worker sees several chunks arrive at different times.
      const buffer = Buffer.from(body)
      const half = Math.max(1, Math.floor(buffer.length / 2))
      request.write(buffer.subarray(0, half))
      setTimeout(() => request.end(buffer.subarray(half)), 15)
    } else request.end(body)
  })
}

/** Retries `check` until it stops throwing: output from another pipe can arrive late. */
async function eventually(check, limitMs = 5_000) {
  const deadline = performance.now() + limitMs
  for (;;) {
    try {
      return check()
    } catch (error) {
      if (performance.now() > deadline) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const worker = await startWorker()
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
const get = (path, options = {}) => call(worker, agent, { path, ...options })
const scenarios = []
const scenario = (name, run) => scenarios.push({ name, run })

scenario('GET returns JSON and the keep-alive socket is reused', async () => {
  const first = await get('/api/hello?x=1')
  assert.equal(first.status, 200)
  assert.equal(first.headers['content-type'], 'application/json')
  assert.deepEqual(first.json(), {
    message: 'Hello from Rust!',
    method: 'GET',
    path: '/api/hello',
  })
  assert.equal(first.headers['content-length'], String(first.body.length))
  const second = await get('/api/hello')
  assert.equal(second.reused, true, 'the second request reuses the socket')
})

scenario('query values arrive decoded', async () => {
  const response = await get(
    '/api/query?query=hello+world&tag=go&tag=%E3%81%82&tag=a%26b&bad=%zz'
  )
  assert.deepEqual(response.json(), {
    query: 'hello world',
    tags: ['go', 'あ', 'a&b'],
  })
})

scenario('POST with content-length echoes the body', async () => {
  const response = await get('/api/hello', {
    method: 'POST',
    body: 'hello sized body',
  })
  assert.equal(response.status, 201)
  assert.equal(response.text(), 'hello sized body')
})

scenario(
  'POST without content-length is chunked and echoes the body',
  async () => {
    const response = await get('/api/hello', {
      method: 'POST',
      body: 'hello chunked body',
      chunked: true,
    })
    assert.equal(response.status, 201)
    assert.equal(response.text(), 'hello chunked body')
    const empty = await get('/api/hello', {
      method: 'POST',
      body: '',
      chunked: true,
    })
    assert.equal(empty.status, 201)
    assert.equal(empty.body.length, 0)
  }
)

scenario('a 3 MiB body round-trips intact, sized and chunked', async () => {
  const body = randomBytes(3 * 1024 * 1024)
  const digest = (buffer) => createHash('sha256').update(buffer).digest('hex')
  for (const chunked of [false, true]) {
    const response = await get('/api/hello', { method: 'POST', body, chunked })
    assert.equal(response.status, 201)
    assert.equal(response.body.length, body.length)
    assert.equal(digest(response.body), digest(body))
  }
})

scenario('HEAD runs GET, reports its length, and sends no body', async () => {
  const getResponse = await get('/api/hello')
  const head = await get('/api/hello', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)
  // The handler saw the method HEAD, so the body (and its length) is one byte longer.
  assert.equal(
    Number(head.headers['content-length']),
    getResponse.body.length + 1
  )
  assert.equal(head.reused, true)
  // The socket is still in sync afterwards.
  assert.equal((await get('/api/hello')).status, 200)
})

scenario('OPTIONS answers 204 with a sorted Allow', async () => {
  const response = await get('/api/hello', { method: 'OPTIONS' })
  assert.equal(response.status, 204)
  assert.equal(response.headers.allow, 'GET, HEAD, OPTIONS, POST')
  assert.equal(response.body.length, 0)
  const postOnly = await get('/api/submit', { method: 'OPTIONS' })
  assert.equal(postOnly.headers.allow, 'OPTIONS, POST')
})

scenario('an undefined method is 405, and HEAD needs a GET', async () => {
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const response = await get('/api/hello', { method })
    assert.equal(response.status, 405, method)
    assert.equal(response.body.length, 0)
  }
  assert.equal((await get('/api/submit', { method: 'HEAD' })).status, 405)
})

scenario('a missing or wrong token is 403', async () => {
  assert.equal(
    (await get('/api/hello', { headers: { [TOKEN_HEADER]: 'nope' } })).status,
    403
  )
  assert.equal(
    (await get('/api/hello', { headers: { [TOKEN_HEADER]: undefined } }))
      .status,
    403
  )
  const prefix = worker.token.slice(0, -1)
  assert.equal(
    (await get('/api/hello', { headers: { [TOKEN_HEADER]: prefix } })).status,
    403
  )
  // Authentication comes first: a bad token with an unknown route is still 403.
  const response = await get('/api/hello', {
    headers: { [TOKEN_HEADER]: 'nope', [ROUTE_HEADER]: '/nope' },
  })
  assert.equal(response.status, 403)
})

scenario('a missing, unknown or repeated x-matched-path is 404', async () => {
  assert.equal(
    (await get('/api/hello', { headers: { [ROUTE_HEADER]: undefined } }))
      .status,
    404
  )
  assert.equal((await get('/api/hello', { route: '/api/other' })).status, 404)
  const twice = await get('/api/hello', {
    headers: { [ROUTE_HEADER]: ['/api/hello', '/api/hello'] },
  })
  assert.equal(twice.status, 404)
  // The path never selects the route.
  assert.equal(
    (await get('/api/hello', { route: '/items/[slug]' })).status,
    404
  )
})

scenario('route parameters match the documented table', async () => {
  const table = [
    ['/items/a', '/items/[slug]', { param: 'a', values: ['a'], present: true }],
    [
      '/blog/a/b',
      '/blog/[...slug]',
      { param: 'a/b', values: ['a', 'b'], present: true },
    ],
    [
      '/blog/a%2Fb/c',
      '/blog/[...slug]',
      { param: 'a/b/c', values: ['a/b', 'c'], present: true },
    ],
    ['/docs', '/docs/[[...slug]]', { param: null, values: [], present: false }],
    [
      '/docs/x/y?z=1',
      '/docs/[[...slug]]',
      { param: 'x/y', values: ['x', 'y'], present: true },
    ],
    // The matched ID has no basePath; the worker's pattern does.
    [
      '/base/users/7',
      '/users/[id]',
      { param: '7', values: ['7'], present: true },
    ],
  ]
  for (const [path, route, expected] of table) {
    const response = await get(path, { route })
    assert.equal(response.status, 200, path)
    assert.deepEqual(response.json(), expected, path)
  }
})

scenario(
  'a path that does not fit the route is 404, a bad escape is 400',
  async () => {
    assert.equal((await get('/items', { route: '/items/[slug]' })).status, 404)
    assert.equal((await get('/blog', { route: '/blog/[...slug]' })).status, 404)
    assert.equal(
      (await get('/items/a/b', { route: '/items/[slug]' })).status,
      404
    )
    assert.equal(
      (await get('/items/%zz', { route: '/items/[slug]' })).status,
      400
    )
    assert.equal(
      (await get('/items/%ff', { route: '/items/[slug]' })).status,
      400
    )
    // The agent still works after the worker closed those connections.
    assert.equal((await get('/api/hello')).status, 200)
  }
)

scenario('several Set-Cookie headers arrive as separate fields', async () => {
  const response = await get('/api/cookies')
  assert.deepEqual(response.headers['set-cookie'], [
    'theme=dark; Path=/; HttpOnly',
    'lang=ja; Path=/',
  ])
})

scenario('handlers do not see the private headers', async () => {
  const response = await get('/api/headers', { headers: { 'x-test': 'seen' } })
  const { names, test } = response.json()
  assert.equal(test, 'seen')
  assert.ok(names.includes('host'))
  assert.ok(
    !names.includes(TOKEN_HEADER) && !names.includes(ROUTE_HEADER),
    names.join()
  )
})

scenario('a handler panic aborts only its connection', async () => {
  await assert.rejects(get('/api/panic'), (error) => {
    assert.match(
      String(error.code ?? error.message),
      /ECONNRESET|socket hang up/
    )
    return true
  })
  // The panic is logged before the connection drops, but stderr is another pipe.
  await eventually(() =>
    assert.match(
      worker.stderr(),
      /native route panic: this handler always panics/
    )
  )
  for (let i = 0; i < 3; i++) await assert.rejects(get('/api/panic'))
  // The worker itself is fine.
  assert.equal((await get('/api/hello')).status, 200)
})

let latency
scenario('p50 latency of 200 sequential keep-alive GETs', async () => {
  const warmup = await get('/api/hello')
  assert.equal(warmup.status, 200)
  const times = []
  let reused = 0
  for (let i = 0; i < 200; i++) {
    const started = performance.now()
    const response = await get('/api/hello')
    times.push(performance.now() - started)
    assert.equal(response.status, 200)
    if (response.reused) reused++
  }
  assert.equal(reused, 200, 'every timed request reuses the socket')
  times.sort((a, b) => a - b)
  latency = { p50: times[100], p95: times[190], min: times[0], max: times[199] }
})

scenario(
  'an in-flight request finishes after stdin closes, then the worker exits 0',
  async () => {
    const slow = get('/api/slow')
    await new Promise((resolve) => setTimeout(resolve, 100))
    const closedAt = performance.now()
    worker.child.stdin.end()
    const response = await slow
    assert.equal(response.status, 200)
    assert.equal(response.text(), 'slow done')
    assert.equal(response.headers.connection, 'close')
    const { code, signal } = await worker.exited
    assert.equal(signal, null)
    assert.equal(code, 0)
    assert.ok(
      performance.now() - closedAt < 5_000,
      'exits promptly once drained'
    )
    // Nothing is listening any more.
    await assert.rejects(
      get('/api/hello'),
      (error) => error.code === 'ECONNREFUSED'
    )
  }
)

scenario('an idle worker exits 0 as soon as stdin closes', async () => {
  const idle = await startWorker()
  const idleAgent = new http.Agent({ keepAlive: true })
  const response = await call(idle, idleAgent, { path: '/api/hello' })
  assert.equal(response.status, 200)
  const closedAt = performance.now()
  idle.child.stdin.end()
  const { code, signal } = await idle.exited
  idleAgent.destroy()
  assert.equal(signal, null)
  assert.equal(code, 0)
  const exitMs = performance.now() - closedAt
  assert.ok(exitMs < 3_000, `exit took ${exitMs} ms`)
  results.idleExitMs = Number(exitMs.toFixed(1))
})

const results = { readyMs: Number(worker.readyMs.toFixed(1)) }
let passed = 0
try {
  for (const { name, run } of scenarios) {
    await run()
    passed++
    console.log(`ok - ${name}`)
  }
} catch (error) {
  console.error(`not ok - ${scenarios[passed]?.name}`)
  console.error(error)
  worker.child.kill('SIGKILL')
  process.exit(1)
} finally {
  agent.destroy()
}

results.latencyMs = Object.fromEntries(
  Object.entries(latency).map(([key, value]) => [key, Number(value.toFixed(3))])
)
console.log(JSON.stringify(results))
console.log(`${passed} scenarios passed`)
console.log(`P50_MS=${latency.p50.toFixed(3)}`)
