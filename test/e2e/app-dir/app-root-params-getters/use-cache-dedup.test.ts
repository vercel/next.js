import { nextTestSetup } from 'e2e-utils'
import { randomUUID } from 'crypto'
import { join } from 'path'
import { retry } from 'next-test-utils'

describe('app-root-param-getters - cache dedup with root params', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'use-cache-dedup'),
  })

  beforeAll(async () => {
    if (isNextDev) {
      // Compile the page before the concurrent test requests. Without an `id`,
      // the page skips `readCachedValue()`, so its root parameter dependencies
      // remain unknown.
      await next.render('/ca/en/write-failure')
    }
  })

  // The control route and cache handler share process-local test state.
  // @force-gate !deploy
  it('persists a joining root value after the shared producer cache write fails', async () => {
    const id = `write-failure-${randomUUID()}`
    const control = (action: string) =>
      next.fetch(`/write-failure-control?id=${id}`, {
        method: 'POST',
        body: action,
      })
    const readState = () =>
      next.fetch('/write-failure-control').then(
        (response) =>
          response.json() as Promise<{
            requestedLanguages: string[]
            generatedLanguages: string[]
            failedWriteLanguages: string[]
            writtenLanguages: string[]
          }>
      )
    // Keep the English cached call pending until the French request starts.
    // Both calls initially use the key without root parameters because the
    // wrapper has not collected the English call's `lang` dependency yet.
    await control('hold-fill')
    const english = next.render$(`/ca/en/write-failure?id=${id}`)
    let french: ReturnType<typeof next.render$> | undefined
    try {
      await retry(async () => {
        expect((await readState()).generatedLanguages).toEqual(['en'])
      })
      french = next.render$(`/ca/fr/write-failure?id=${id}`)
      await retry(async () => {
        const state = await readState()
        expect(state.requestedLanguages).toEqual(['en', 'fr'])
        expect(state.generatedLanguages).toEqual(['en'])
      })
      // The English `set()` calls reject. The French request must still retry
      // the lookup with its own `lang` value and return French data.
      await control('release-fill')
      const [englishPage, frenchPage] = await Promise.all([english, french])
      expect(englishPage('#value').text()).toStartWith('en:')
      const frenchValue = frenchPage('#value').text()
      expect(frenchValue).toStartWith('fr:')
      await retry(async () => {
        const state = await readState()
        expect(state.failedWriteLanguages).toContain('en')
        expect(state.writtenLanguages).toContain('fr')
      })
      // The next request must reuse the stored French entry. Another execution
      // of `readCachedValue()` would generate a new UUID.
      expect(
        (await next.render$(`/ca/fr/write-failure?id=${id}`))('#value').text()
      ).toBe(frenchValue)
    } finally {
      await control('release-fill')
      await Promise.allSettled([english, french])
    }
  })

  it('should key a joining outer cache by the root params read by its inner cache', async () => {
    const english = await next.render$('/ca/en/nested?prime=1')
    expect(english('#first').text()).toBe('en')
    expect(english('#second').text()).toBe('en')

    const french = await next.render$('/ca/fr/nested')
    expect(french('#first')).toHaveLength(0)
    expect(french('#second').text()).toBe('fr')
  })

  // Each outer entry must vary by the root param read by its inner cache. The
  // outer functions return `early` while `tail` keeps the inner stream open.
  it('should key an outer cache by root params of an inner cache with a delayed Flight tail', async () => {
    const english = await next.render$('/ca/en/flight-tail')
    expect(english('#value').text()).toBe('en')

    const french = await next.render$('/ca/fr/flight-tail')
    expect(french('#value').text()).toBe('fr')
  })

  it('should key outer caches that join an inner cache by root params with a delayed Flight tail', async () => {
    const english = await next.render$('/ca/en/flight-tail-joined')
    expect(english('#first').text()).toBe('en')
    expect(english('#second').text()).toBe('en')

    const french = await next.render$('/ca/fr/flight-tail-joined')
    expect(french('#first').text()).toBe('fr')
    expect(french('#second').text()).toBe('fr')
  })

  // Cross-request deduplication requires a shared server process, and the
  // cold-fill join window is only deterministic with prebuilt routes.
  // @force-gate start
  it('should not fork a cold root-param fill into unstable_cache', async () => {
    // The direct request becomes the leader of the cold fill, registered under
    // the coarse key because no root param reads are known yet.
    const directPromise = next.render$('/ca/en/cold-join/direct')

    // Give the leader a head start so the mixed request joins its fill instead
    // of becoming the leader itself.
    await new Promise((resolve) => setTimeout(resolve, 500))

    // unstable_cache joins under the same coarse key with rootParams undefined.
    // It must not fork the leader's root-param-specific entry.
    const mixed = await next.render$('/ca/fr/cold-join/mixed')
    const direct = await directPromise

    expect(JSON.parse(direct('#value').text())).toMatchObject({ lang: 'en' })

    // The join must fail closed: no forked value is served, and nothing is
    // persisted for later unstable_cache calls.
    expect(mixed('#value')).toHaveLength(0)
    expect(next.cliOutput).toContain(
      'Error: Route /[countryCode]/[lang]/cold-join/mixed used root params (lang) inside `"use cache"` nested within `unstable_cache`. Root params are not available in this context.'
    )

    const mixedAgain = await next.render$('/ca/fr/cold-join/mixed')
    expect(mixedAgain('#value')).toHaveLength(0)
  })

  // Cross-request deduplication requires a shared server process. Deployed
  // requests can reach different function instances.
  // @force-gate !deploy
  it('should dedupe same root params and isolate different root params', async () => {
    // Three concurrent requests: ca/en, ca/fr, ca/fr.
    const [$en, $fr1, $fr2] = await Promise.all([
      next.render$('/ca/en'),
      next.render$('/ca/fr'),
      next.render$('/ca/fr'),
    ])

    const randomEn = $en('#random').text()
    const randomFr1 = $fr1('#random').text()
    const randomFr2 = $fr2('#random').text()

    expect(randomEn).toBeTruthy()
    expect(randomFr1).toBeTruthy()

    // ca/en and ca/fr should have different results (isolation).
    expect(randomEn).not.toBe(randomFr1)

    // Both ca/fr requests should have the same result (deduped).
    expect(randomFr1).toBe(randomFr2)
  })

  // These cross-request cache checks require a shared server process. Deployed
  // requests can reach different function instances.
  // @force-gate !deploy
  it('should dedupe same root params and isolate different root params for private caches', async () => {
    // Three concurrent requests: ca/en, ca/fr, ca/fr.
    const [$en, $fr1, $fr2] = await Promise.all([
      next.render$('/ca/en/use-cache-private'),
      next.render$('/ca/fr/use-cache-private'),
      next.render$('/ca/fr/use-cache-private'),
    ])

    const randomEn = $en('#random').text()
    const randomFr1 = $fr1('#random').text()
    const randomFr2 = $fr2('#random').text()

    expect(randomEn).toBeTruthy()
    expect(randomFr1).toBeTruthy()

    // Different root params produce different entries, in dev and production.
    expect(randomEn).not.toBe(randomFr1)

    if (isNextDev) {
      // In dev, private caches are persisted and participate in cross-request
      // deduplication keyed by root params, so the two ca/fr requests join one
      // in-flight invocation and share a single fill.
      expect(randomFr1).toBe(randomFr2)
    } else {
      // In production, private caches are not persisted and are never deduped
      // across requests, so each ca/fr request generates its own value.
      expect(randomFr1).not.toBe(randomFr2)
    }
  })
})
