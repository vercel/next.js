// @ts-check

// A cache handler that persists entries to disk, so that an entry written by
// one `next start` process is read by the next one (simulating a shared remote
// cache across instances).

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const dir = path.join(__dirname, '.remote-cache')

/** @param {string} cacheKey */
function fileFor(cacheKey) {
  const hash = crypto.createHash('sha256').update(cacheKey).digest('hex')
  return path.join(dir, hash + '.json')
}

/**
 * @type {import('next/cache').CacheHandler}
 */
const cacheHandler = {
  async get(cacheKey) {
    const file = fileFor(cacheKey)
    if (!fs.existsSync(file)) {
      console.log('FileCacheHandler::get miss')
      return undefined
    }
    console.log('FileCacheHandler::get hit')
    const { value, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bytes = Buffer.from(value, 'base64')
    return {
      ...rest,
      value: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes))
          controller.close()
        },
      }),
    }
  },

  async set(cacheKey, pendingEntry) {
    const entry = await pendingEntry
    const chunks = []
    const reader = entry.value.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
    }
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      fileFor(cacheKey),
      JSON.stringify({
        ...entry,
        value: Buffer.concat(chunks).toString('base64'),
      })
    )
    console.log('FileCacheHandler::set')
  },

  async refreshTags() {},

  async getExpiration() {
    return 0
  },

  async updateTags() {},
}

module.exports = cacheHandler
