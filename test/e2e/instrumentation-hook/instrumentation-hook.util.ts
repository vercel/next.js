import { nextTestSetup } from 'e2e-utils'
import path from 'path'

export function describeCase(
  caseName: string,
  callback: (context: ReturnType<typeof nextTestSetup>) => void
) {
  describe(caseName, () => {
    const context = nextTestSetup({
      files: path.join(__dirname, caseName),
    })

    callback(context)
  })
}
