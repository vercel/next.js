import { createSandbox } from 'development-sandbox'
import { runRscBuildErrorsTests } from './rsc-build-errors.util'

runRscBuildErrorsTests(({ next }) => {
  describe("importing 'next/cache' APIs in a client component", () => {
    test.each(['revalidatePath', 'revalidateTag', 'cacheLife', 'cacheTag'])(
      '%s is not allowed',
      async (api) => {
        await using sandbox = await createSandbox(
          next,
          undefined,
          `/server-with-errors/next-cache-in-client/${api.toLowerCase()}`,
          // The page fails to compile. Wait for the overlay, not hydration.
          { waitHydration: false }
        )
        const { session } = sandbox
        await session.waitForRedbox()
        expect(await session.getRedboxSource()).toInclude(
          `You're importing a module that depends on "${api}" into a React Client Component module. This API is only available in Server Components but one of its parents is marked with "use client", so this module is also a Client Component.`
        )
      }
    )
  })
})
