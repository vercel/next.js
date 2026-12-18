import {
  createWorkerKillBudget,
  describeKilledWork,
  getStaticWorkerMemoryOptions,
  isStaticWorkerKillRecoveryEnabled,
  recoverMemoryAfterWorkerKill,
} from './static-worker-memory'

describe('describeKilledWork', () => {
  it('names what the killed worker was doing', () => {
    expect(describeKilledWork([])).toBe('starting up or idle')
    expect(describeKilledWork(['isPageStatic'])).toBe('collecting page data')
    expect(describeKilledWork(['exportPages'])).toBe('generating static pages')
    expect(describeKilledWork(['exportPagesAdaptive'])).toBe(
      'generating static pages'
    )
  })
})

describe('isStaticWorkerKillRecoveryEnabled', () => {
  it('needs the flag, Linux and child process workers', () => {
    const on = { staticGenerationAdaptive: true }
    expect(isStaticWorkerKillRecoveryEnabled(on, 'linux')).toBe(true)
    expect(isStaticWorkerKillRecoveryEnabled(on, 'darwin')).toBe(false)
    expect(isStaticWorkerKillRecoveryEnabled(on, 'win32')).toBe(false)
    expect(
      isStaticWorkerKillRecoveryEnabled({ ...on, workerThreads: true }, 'linux')
    ).toBe(false)
    expect(
      isStaticWorkerKillRecoveryEnabled(
        { staticGenerationAdaptive: false },
        'linux'
      )
    ).toBe(false)
    expect(isStaticWorkerKillRecoveryEnabled({}, 'linux')).toBe(false)
  })
})

describe('getStaticWorkerMemoryOptions', () => {
  const recover = () => Promise.resolve()

  it('changes nothing when disabled', () => {
    expect(
      getStaticWorkerMemoryOptions({
        enabled: false,
        recover,
        budget: createWorkerKillBudget(),
      })
    ).toEqual({ env: {}, workerKillRecovery: undefined })
  })

  it('biases the OOM killer toward workers and replays only safe calls', () => {
    const budget = createWorkerKillBudget()
    const { env, workerKillRecovery } = getStaticWorkerMemoryOptions({
      enabled: true,
      recover,
      budget,
    })
    expect(env).toEqual({ __NEXT_WORKER_OOM_SCORE_ADJ: '1000' })
    expect(workerKillRecovery?.recover).toBe(recover)
    expect(workerKillRecovery?.budget).toBe(budget)
    for (const method of [
      'hasCustomGetInitialProps',
      'isPageStatic',
      'getDefinedNamedExports',
      'exportPages',
    ]) {
      expect(workerKillRecovery?.isRecoverable(method)).toBe(true)
    }
    // The adaptive scheduler retries its own pages; anything else isn't
    // known to be safe to run again.
    expect(workerKillRecovery?.isRecoverable('exportPagesAdaptive')).toBe(false)
    expect(workerKillRecovery?.isRecoverable('someNewMethod')).toBe(false)
    expect(workerKillRecovery?.isRecoverable('toString')).toBe(false)
  })
})

describe('recoverMemoryAfterWorkerKill', () => {
  it('waits for Turbopack to finish shutting down', async () => {
    let finishShutdown: () => void = () => {}
    const pendingShutdown = new Promise<void>((resolve) => {
      finishShutdown = resolve
    })
    let recovered = false
    const recovery = recoverMemoryAfterWorkerKill({ pendingShutdown }).then(
      () => {
        recovered = true
      }
    )

    await new Promise((resolve) => setImmediate(resolve))
    expect(recovered).toBe(false)

    finishShutdown()
    await recovery
    expect(recovered).toBe(true)
  })

  it('still recovers when the shutdown failed', async () => {
    await expect(
      recoverMemoryAfterWorkerKill({
        pendingShutdown: Promise.reject(new Error('shutdown failed')),
      })
    ).resolves.toBeUndefined()
  })
})
