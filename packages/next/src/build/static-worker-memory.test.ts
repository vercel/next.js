import {
  createWorkerKillBudget,
  getStaticWorkerMemoryOptions,
  recoverMemoryAfterWorkerKill,
} from './static-worker-memory'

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
    expect(env).toEqual({ __NEXT_WORKER_OOM_SCORE_ADJ: '1' })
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
