//@ts-check

const { gzipSync, gunzipSync } = require('node:zlib')

const TIMINGS_SNAPSHOT_PREFIX = 'test-timings-snapshot:v2:'
const DEFAULT_SNAPSHOT_TTL_SECONDS = 2 * 60 * 60

/**
 * Encodes a timings payload as a gzipped base64 string prefixed with `gz:` so
 * Redis REST clients do not attempt to JSON-parse it automatically and large
 * multi-variant timing maps stay well under single-value size limits.
 *
 * @param {unknown} data
 * @returns {string}
 */
function encodeTimingsSnapshot(data) {
  return (
    'gz:' +
    gzipSync(Buffer.from(JSON.stringify(data), 'utf8')).toString('base64')
  )
}

/**
 * Decodes a snapshot value read from KV (`gz:<base64>`, raw JSON string, or
 * already-parsed object). Returns `null` if the payload cannot be decoded.
 *
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
function decodeTimingsSnapshot(raw) {
  if (raw == null) return null
  try {
    if (typeof raw === 'string') {
      const jsonText = raw.startsWith('gz:')
        ? gunzipSync(Buffer.from(raw.slice(3), 'base64')).toString('utf8')
        : raw
      const parsed = JSON.parse(jsonText)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : null
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      return /** @type {Record<string, any>} */ (raw)
    }
  } catch {
    return null
  }
  return null
}

/**
 * Fetches or atomically freezes a shared test-timings snapshot in KV keyed by
 * `snapshotKey` (e.g. per commit SHA or CI invocation ID).
 *
 * - First shard to arrive fetches live timings and writes them with
 *   `SET key payload NX EX ttlSeconds`.
 * - Concurrent/subsequent shards for the same `snapshotKey` read the frozen
 *   snapshot so every shard 1/N..N/N computes the exact same partition even if
 *   other CI runs write live timings to KV in parallel.
 * - Each new commit / snapshot ID misses the previous key and immediately reads
 *   fresh timings from KV.
 *
 * @param {{
 *   client: {
 *     get: (key: string) => Promise<unknown>,
 *     set: (
 *       key: string,
 *       value: string,
 *       opts: { nx: true, ex: number }
 *     ) => Promise<unknown>,
 *   },
 *   retry: (op: () => Promise<any>, name: string) => Promise<any>,
 *   snapshotKey: string | undefined,
 *   fetchLiveTimings: () => Promise<Record<string, any> | null>,
 *   ttlSeconds?: number,
 * }} opts
 * @returns {Promise<Record<string, any> | null>}
 */
async function fetchOrCreateTimingsSnapshot({
  client,
  retry,
  snapshotKey,
  fetchLiveTimings,
  ttlSeconds = DEFAULT_SNAPSHOT_TTL_SECONDS,
}) {
  if (!snapshotKey) {
    return await fetchLiveTimings()
  }

  const existing = await retry(
    () => client.get(snapshotKey),
    'fetch timing snapshot'
  )
  const decodedExisting = decodeTimingsSnapshot(existing)
  if (decodedExisting) {
    console.log(`Loaded shared timing snapshot from KV (${snapshotKey})`)
    return decodedExisting
  }

  const live = await fetchLiveTimings()
  if (!live) {
    return null
  }

  const payload = encodeTimingsSnapshot(live)
  let setResult
  try {
    setResult = await retry(
      () => client.set(snapshotKey, payload, { nx: true, ex: ttlSeconds }),
      'store timing snapshot'
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/\b(NOPERM|READONLY)\b/i.test(message)) {
      console.warn(
        `KV token cannot write timing snapshot (${message}); using live timings`
      )
      return live
    }
    throw err
  }

  if (setResult === 'OK' || setResult === true) {
    console.log(`Stored shared timing snapshot in KV (${snapshotKey})`)
    return live
  }

  const winner = await retry(
    () => client.get(snapshotKey),
    'read winning timing snapshot'
  )
  const decodedWinner = decodeTimingsSnapshot(winner)
  if (decodedWinner) {
    console.log(
      `Loaded winning shared timing snapshot from KV (${snapshotKey})`
    )
    return decodedWinner
  }

  return live
}

module.exports = {
  TIMINGS_SNAPSHOT_PREFIX,
  DEFAULT_SNAPSHOT_TTL_SECONDS,
  encodeTimingsSnapshot,
  decodeTimingsSnapshot,
  fetchOrCreateTimingsSnapshot,
}
