import https from 'node:https'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

let agent: https.Agent | undefined
let agentFingerprint: string | undefined

function getPinnedAgent(fingerprint: string): https.Agent {
  if (!agent || agentFingerprint !== fingerprint) {
    agent?.destroy()
    agent = new https.Agent({
      keepAlive: true,
      checkServerIdentity: (_hostname, certificate) => {
        if (certificate.fingerprint256 !== fingerprint) {
          return new Error('Internal HTTPS certificate does not match server')
        }
        return undefined
      },
    })
    agentFingerprint = fingerprint
  }
  return agent
}

function fetchPinnedHttps(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  fingerprint: string
): Promise<Response> {
  const request = new Request(input, init)
  const headers = new Headers(request.headers)
  // Core HTTPS does not decompress responses as fetch does.
  headers.set('accept-encoding', 'identity')

  return new Promise<Response>((resolve, reject) => {
    const outgoing = https.request(
      request.url,
      {
        method: request.method,
        headers: Object.fromEntries(headers),
        agent: getPinnedAgent(fingerprint),
      },
      (incoming) => {
        const status = incoming.statusCode
        if (status === undefined) {
          incoming.destroy()
          reject(new Error('Internal HTTPS response has no status'))
          return
        }

        const responseHeaders = new Headers()
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item)
          } else if (value !== undefined) {
            responseHeaders.append(name, value)
          }
        }

        const hasBody =
          request.method !== 'HEAD' && ![204, 205, 304].includes(status)
        if (!hasBody) incoming.resume()
        resolve(
          new Response(
            hasBody
              ? (Readable.toWeb(incoming) as ReadableStream<Uint8Array>)
              : null,
            {
              status,
              statusText: incoming.statusMessage,
              headers: responseHeaders,
            }
          )
        )
      }
    )

    outgoing.on('error', reject)
    const abort = () => outgoing.destroy(request.signal.reason)
    request.signal.addEventListener('abort', abort, { once: true })
    outgoing.once('close', () =>
      request.signal.removeEventListener('abort', abort)
    )

    if (request.signal.aborted) {
      abort()
    } else if (request.body) {
      void pipeline(
        Readable.fromWeb(
          request.body as import('node:stream/web').ReadableStream
        ),
        outgoing
      ).catch(reject)
    } else {
      outgoing.end()
    }
  })
}

/** Wrap only Server Action requests to this process's private HTTPS origin. */
export function withPrivateOriginHttps(
  originalFetch: typeof fetch
): typeof fetch {
  return (input, init) => {
    const fingerprint = process.env.__NEXT_PRIVATE_ORIGIN_CERT_SHA256
    const privateOrigin = process.env.__NEXT_PRIVATE_ORIGIN
    if (
      !fingerprint ||
      !privateOrigin ||
      Reflect.get(init?.next ?? {}, 'internal') !== 1
    ) {
      return originalFetch(input, init)
    }

    let url: URL
    try {
      url = new URL(input instanceof Request ? input.url : input)
    } catch {
      return originalFetch(input, init)
    }
    if (url.protocol !== 'https:' || url.origin !== privateOrigin) {
      return originalFetch(input, init)
    }

    return fetchPinnedHttps(input, init, fingerprint)
  }
}
