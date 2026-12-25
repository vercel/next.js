// The standalone `server.js` hands its build-time config to Next.js in the
// same process, through a global, instead of through the environment.
//
// Child processes inherit `process.env`, and Linux rejects any single
// environment string longer than 128 KiB (MAX_ARG_STRLEN) with E2BIG. When
// the whole config was serialized into `__NEXT_PRIVATE_STANDALONE_CONFIG`, a
// large config made every `spawn`/`exec` in the app fail, including the
// processes Next.js starts itself. The environment variable now only marks
// the server as standalone.

const STANDALONE_CONFIG_KEY = Symbol.for('next.standalone.config')

export const STANDALONE_CONFIG_ENV_FLAG = '1'

type GlobalWithStandaloneConfig = typeof globalThis & {
  [STANDALONE_CONFIG_KEY]?: object
}

/**
 * Returns the config written into the standalone `server.js` at build time,
 * or `undefined` when this process isn't a standalone server.
 */
export function getStandaloneConfig(): object | undefined {
  const holder = globalThis as GlobalWithStandaloneConfig
  const inProcessConfig = holder[STANDALONE_CONFIG_KEY]
  if (inProcessConfig) {
    // Return a fresh copy each time, like parsing the JSON did, so freezing
    // or changing the result never touches the object `server.js` passed to
    // `startServer`.
    return structuredClone(inProcessConfig)
  }

  const envValue = process.env.__NEXT_PRIVATE_STANDALONE_CONFIG
  if (envValue && envValue !== STANDALONE_CONFIG_ENV_FLAG) {
    // A `server.js` from an older build, or a custom server copied from one,
    // still puts the serialized config in the environment. Move it into this
    // process and shrink the variable so child processes don't inherit it.
    holder[STANDALONE_CONFIG_KEY] = JSON.parse(envValue)
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = STANDALONE_CONFIG_ENV_FLAG
    return structuredClone(holder[STANDALONE_CONFIG_KEY])
  }

  return undefined
}
