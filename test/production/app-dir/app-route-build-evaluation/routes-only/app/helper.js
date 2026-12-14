if (process.env.TEST_BUILD_ONLY) {
  throw new Error('Imported helper while building a request-time route')
}

export function item(id) {
  return `item ${id}`
}
