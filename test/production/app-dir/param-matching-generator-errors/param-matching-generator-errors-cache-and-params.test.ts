import { setupParamMatchingGeneratorErrors } from '../param-matching-generator-errors.util'

describe('param-matching-generator-errors', () => {
  const buildRoute = setupParamMatchingGeneratorErrors()

  it('names the matching generator when private caching needs a request', async () => {
    const output = await buildRoute('private-cache')
    expect(output).toContain(
      '`"use cache: private"` needs an active request, so it can\'t be used during `unstable_generateParamMatching`'
    )
  })

  it('names the matching generator before the general render-phase revalidation error', async () => {
    const output = await buildRoute('revalidate')
    expect(output).toContain(
      '`revalidatePath("/")` can\'t be called inside `unstable_generateParamMatching`. Call it from a Server Action or Route Handler instead.'
    )
  })

  it('does not suggest that the matching generator receives parent gSP values', async () => {
    const output = await buildRoute('root-params')
    expect(output).toContain(
      "Route /[lang]/root-params/[slug] used `import('next/root-params').lang()` inside `unstable_generateParamMatching`, but the `lang` parameter is not available in this build-time generator."
    )
    expect(output).not.toContain('was not provided by a parent')
  })
})
