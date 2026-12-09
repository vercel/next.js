import { get } from 'node:http'

/**
 * Requests `key` from the test data service and resolves with the response
 * body. The test holds or releases responses per key to control when a cache
 * fill completes. Raw `node:http` is used instead of `fetch`, so that the
 * request isn't affected by Next.js' fetch instrumentation.
 */
export function barrier(key: string): Promise<string> {
  return new Promise((resolve, reject) => {
    get(`${process.env.TEST_DATA_SERVICE_URL}?key=${key}`, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve(body))
      response.on('error', reject)
    }).on('error', reject)
  })
}
