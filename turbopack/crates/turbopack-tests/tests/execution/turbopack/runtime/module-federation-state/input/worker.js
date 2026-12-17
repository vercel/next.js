function register(url) {
  // A registration from a script outside the current execution stack supplies
  // its script URL, just like chunks emitted into the initial HTML.
  self.TURBOPACK.push([{ getAttribute: () => url }])
}

async function checkChunkLoading() {
  const url = '/federation-loader-fixture.js'
  const first = __turbopack_load_by_url__(url)
  const pendingIsStable = first === __turbopack_load_by_url__(url)
  let registered = false
  first.then(() => (registered = true))
  await __turbopack_load_by_url__(url, true)
  const loadDidNotRegister = self.loadedExternalFixture === true && !registered
  register(url)
  await first
  const completedIsStable =
    __turbopack_load_by_url__(url) === __turbopack_load_by_url__(url)

  const initialUrl = '/previously-registered-federation-fixture.js'
  register(initialUrl)
  const initial = __turbopack_load_by_url__(initialUrl)
  const initiallyRegisteredIsStable =
    initial === __turbopack_load_by_url__(initialUrl)
  await initial

  // A synchronous loader failure must not leave a pending resolver in cache.
  const badUrl = '/federation-loader-fixture.unknown'
  const rejection1 = __turbopack_load_by_url__(badUrl, true)
  const firstError = await rejection1.catch((error) => error.message)
  const rejection2 = __turbopack_load_by_url__(badUrl, true)
  const secondError = await rejection2.catch((error) => error.message)
  const rejectedTwice =
    rejection1 !== rejection2 &&
    firstError.includes("can't infer type of chunk") &&
    secondError.includes("can't infer type of chunk")

  return {
    pendingIsStable,
    loadDidNotRegister,
    completedIsStable,
    initiallyRegisteredIsStable,
    rejectedTwice,
  }
}

checkChunkLoading().then(
  (result) => self.postMessage(result),
  (error) => self.postMessage({ error: String(error) })
)
