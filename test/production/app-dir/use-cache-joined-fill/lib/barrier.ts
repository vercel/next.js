/**
 * Requests `key` from the test data service and resolves with the response
 * body. The test holds or releases responses per key to control when a cache
 * fill completes.
 */
export async function barrier(key: string): Promise<string> {
  const response = await fetch(
    `${process.env.TEST_DATA_SERVICE_URL}?key=${key}`
  )
  return response.text()
}
