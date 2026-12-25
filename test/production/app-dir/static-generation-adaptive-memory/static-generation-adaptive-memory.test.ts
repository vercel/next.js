import { nextTestSetup } from 'e2e-utils'

type ProbeObservation = {
  kind: 'probe'
  pool: number
  round: number
  slot: number
  workerId: string
  allocated: number
  rss: number
}

type Observation =
  | { kind: 'pool'; pool: number; size: number }
  | { kind: 'spawn'; pool: number; pid: number }
  | ProbeObservation
  | {
      kind: 'phase'
      phase: string
      slots: number
      machineMemoryLimit: number
      idleAllocated: number
      idleRss: number
    }
  | {
      kind: 'step'
      pool: number
      phase: string
      slot: number
      workerId: string
      rssLimit: number
      submitted: number
    }

// This verifies the local CLI's physical worker pool, IPC pinning, and memory
// probes. A deployment cannot expose those processes or preload their sensors.
describe('static-generation-adaptive-memory', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { NODE_OPTIONS: '--require ./observe-workers.cjs' },
  })

  it('reserves memory retained by workers outside a shrinking render phase', async () => {
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)

    const observations: Observation[] = (
      await next.readFile('worker-memory-observations.jsonl')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    // Report missing instrumentation before comparing individual measurements.
    expect(new Set(observations.map(({ kind }) => kind))).toEqual(
      new Set(['pool', 'spawn', 'probe', 'phase', 'step'])
    )
    expect(observations.filter((entry) => entry.kind === 'pool')).toEqual([
      { kind: 'pool', pool: 1, size: 3 },
    ])

    const phases = observations.filter((entry) => entry.kind === 'phase')
    const measurements = observations.filter(
      (entry): entry is ProbeObservation => entry.kind === 'probe'
    )
    const allSteps = observations.filter((entry) => entry.kind === 'step')
    expect(phases.map(({ phase, slots }) => [phase, slots])).toEqual([
      ['initial', 2],
      ['final', 1],
    ])

    for (const [index, phase] of phases.entries()) {
      const probes = measurements
        .filter((entry) => entry.kind === 'probe' && entry.round === index + 1)
        .sort((a, b) => a.slot - b.slot)
      expect(probes.length).toBeGreaterThan(0)

      const idle = probes.filter((probe) => probe.slot >= phase.slots)
      expect(phase.idleAllocated).toBe(
        idle.reduce((sum, entry) => sum + entry.allocated, 0)
      )
      expect(phase.idleRss).toBe(
        idle.reduce((sum, entry) => sum + entry.rss, 0)
      )

      const steps = allSteps.filter((entry) => entry.phase === phase.phase)
      expect(new Set(steps.map((entry) => entry.slot)).size).toBe(phase.slots)
      for (const step of steps) {
        const probe = probes.find(({ slot }) => slot === step.slot)
        if (probe) expect(step.workerId).toBe(probe.workerId)
      }
      if (phase.phase === 'final') {
        // The final phase reuses the physical workers that had rendering
        // work before this phase. At least one is outside its single slot.
        const physicalWorkers = observations
          .filter((entry) => entry.kind === 'spawn')
          .map(({ pid }) => `pid-${pid}`)
        expect(probes.map(({ workerId }) => workerId).sort()).toEqual(
          physicalWorkers.sort()
        )
        expect(idle.length).toBeGreaterThan(0)
        // Idle memory alone exhausts the budget. Rendering must still progress.
        expect(phase.idleAllocated).toBeGreaterThan(
          phase.machineMemoryLimit * 0.85
        )
        expect(steps.length).toBeGreaterThan(0)
        for (const step of steps) {
          expect(step.rssLimit).toBe(0)
          expect(step.submitted).toBeLessThanOrEqual(1)
        }
      }
    }

    const manifest = JSON.parse(
      await next.readFile('.next/prerender-manifest.json')
    )
    for (let id = 0; id < 12; id++) {
      expect(manifest.routes[`/items/${id}`]).toBeDefined()
    }

    const spans = (await next.readFile('.next/trace'))
      .trim()
      .split('\n')
      .flatMap((line) => JSON.parse(line))
      .filter((event) => event.name === 'export-page-worker')
    expect(new Set(spans.map(({ id }) => id)).size).toBe(spans.length)
    expect(spans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tags: {
            page: '/page',
            workerId: expect.stringMatching(/^pid-\d+$/),
            phase: 'initial',
          },
        }),
        expect.objectContaining({
          tags: {
            page: '/items/[id]/page',
            workerId: expect.stringMatching(/^pid-\d+$/),
            phase: 'final',
          },
        }),
      ])
    )
  })
})

describe('static-generation-adaptive static export', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { NODE_OPTIONS: '--require ./observe-workers.cjs' },
  })

  it('only forks the worker that copies pages in the fresh export pool', async () => {
    // Static export requires Cache Components off, including on the CI shard
    // that enables them by default.
    await next.patchFile(
      'next.config.ts',
      `export default {
        cacheComponents: false,
        output: 'export',
        experimental: { cpus: 8, staticGenerationAdaptive: true },
      }`
    )
    await next.patchFile(
      'pages/legacy.js',
      'export default function Page() { return <p>legacy page</p> }'
    )
    expect((await next.build()).exitCode).toBe(0)
    const observations: Observation[] = (
      await next.readFile('worker-memory-observations.jsonl')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(
      observations.filter((entry) => entry.kind === 'pool').at(-1)
    ).toEqual({ kind: 'pool', pool: 2, size: 8 })
    const copyWorkers = observations.filter(
      (entry) => entry.kind === 'spawn' && entry.pool === 2
    )
    expect(copyWorkers).toHaveLength(1)
    expect(await next.readFile('out/legacy.html')).toContain('legacy page')
  })
})
