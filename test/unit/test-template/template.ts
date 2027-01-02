// Unit tests should test a specific utility without a browser or running
// `next`.
//
// If the code under test can be imported from source and doesn't need bundled
// Next.js, move this file next to its source (e.g.
// `packages/next/src/lib/<module>.test.ts`) and import it with a relative path:
// import { fn } from './<module>'
//
// Keep it in `test/unit/` only when it needs the compiled output, e.g.
// import { htmlEscapeJsonString } from 'next/dist/shared/lib/htmlescape'

describe('{{name}}', () => {
  it('should work', () => {
    expect(1 + 1).toBe(2)
  })
})
