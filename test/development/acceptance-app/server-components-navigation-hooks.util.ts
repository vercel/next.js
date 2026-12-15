/* eslint-env jest */
import { createSandbox } from 'development-sandbox'
import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'
import { outdent } from 'outdent'

export function setupHookTests() {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
    skipStart: true,
  })

  function checkHook(moduleName: string, hooks: string[]) {
    it.each(hooks)('should show error when %s is called', async (hook) => {
      await using sandbox = await createSandbox(
        next,
        new Map([
          [
            'app/page.js',
            outdent`
              import { ${hook} } from '${moduleName}'
              export default function Page() {
                return "Hello world"
              }
            `,
          ],
        ]),
        '/',
        // The page fails to compile. Wait for the overlay, not hydration.
        { waitHydration: false }
      )
      const { session } = sandbox
      await session.waitForRedbox()
      // In webpack when the message too long it gets truncated with `  | ` with new lines.
      // So we need to check for the first part of the message.
      const normalizedSource = await session.getRedboxSource()
      expect(normalizedSource).toContain(
        `You're importing a module that depends on \`${hook}\` into a React Server Component module. This API is only available in Client Components. To fix, mark the file (or its parent) with the \`"use client"\` directive.`
      )
      expect(normalizedSource).toContain(
        `import { ${hook} } from '${moduleName}'`
      )
    })
  }

  return checkHook
}
