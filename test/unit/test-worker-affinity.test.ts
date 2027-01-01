import {
  parseCpuList,
  getWorkerCpuAffinity,
  resolveWorkerCpuPlan,
} from '../lib/test-worker-affinity'

describe('test-worker-affinity', () => {
  describe('parseCpuList', () => {
    it('parses ranges and comma-separated CPU IDs', () => {
      expect(parseCpuList('0-3')).toEqual([0, 1, 2, 3])
      expect(parseCpuList('0-1,4,6-7')).toEqual([0, 1, 4, 6, 7])
      expect(parseCpuList(' 2,0,1 ')).toEqual([0, 1, 2])
    })

    it('returns an empty array for invalid input', () => {
      expect(parseCpuList('')).toEqual([])
      expect(parseCpuList('3-1')).toEqual([])
      expect(parseCpuList('0-foo')).toEqual([])
    })
  })

  describe('getWorkerCpuAffinity', () => {
    it('spreads 8 workers of 4 CPUs evenly across 16 CPUs', () => {
      const cpus = Array.from({ length: 16 }, (_, i) => i)
      const lists = Array.from({ length: 8 }, (_, slot) =>
        getWorkerCpuAffinity(cpus, slot, 8, 4)
      )
      expect(lists).toEqual([
        '0,1,2,3',
        '2,3,4,5',
        '4,5,6,7',
        '6,7,8,9',
        '8,9,10,11',
        '10,11,12,13',
        '12,13,14,15',
        '14,15,0,1',
      ])
    })

    it('respects non-contiguous parent cpusets', () => {
      const cpus = [4, 5, 6, 7, 12, 13, 14, 15]
      expect(getWorkerCpuAffinity(cpus, 0, 4, 2)).toBe('4,5')
      expect(getWorkerCpuAffinity(cpus, 2, 4, 2)).toBe('12,13')
    })

    it('returns null when workerCpus covers or exceeds allowedCpus', () => {
      expect(getWorkerCpuAffinity([0, 1, 2, 3], 0, 4, 4)).toBeNull()
      expect(getWorkerCpuAffinity([0, 1, 2, 3], 0, 4, 8)).toBeNull()
    })
  })

  describe('resolveWorkerCpuPlan', () => {
    it('builds a plan on Linux when NEXT_TEST_WORKER_CPUS < total CPUs', () => {
      const plan = resolveWorkerCpuPlan({
        workerCpusRaw: '4',
        concurrency: 8,
        platform: 'linux',
        readAllowedCpus: () => Array.from({ length: 16 }, (_, i) => i),
      })
      expect(plan).toEqual({
        totalCpus: 16,
        workerCpus: 4,
        slotCpuLists: [
          '0,1,2,3',
          '2,3,4,5',
          '4,5,6,7',
          '6,7,8,9',
          '8,9,10,11',
          '10,11,12,13',
          '12,13,14,15',
          '14,15,0,1',
        ],
      })
    })

    it('disables pinning on non-Linux, unset env, or concurrency <= 1', () => {
      expect(
        resolveWorkerCpuPlan({
          workerCpusRaw: '4',
          concurrency: 8,
          platform: 'darwin',
          readAllowedCpus: () => [0, 1, 2, 3, 4, 5, 6, 7],
        })
      ).toBeNull()
      expect(
        resolveWorkerCpuPlan({
          workerCpusRaw: undefined,
          concurrency: 8,
          platform: 'linux',
          readAllowedCpus: () => [0, 1, 2, 3, 4, 5, 6, 7],
        })
      ).toBeNull()
      expect(
        resolveWorkerCpuPlan({
          workerCpusRaw: '4',
          concurrency: 1,
          platform: 'linux',
          readAllowedCpus: () => [0, 1, 2, 3, 4, 5, 6, 7],
        })
      ).toBeNull()
    })
  })
})
