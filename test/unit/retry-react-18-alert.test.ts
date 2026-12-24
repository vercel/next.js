import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'

type Workflow = {
  name: string
  on: Record<string, unknown>
  jobs: Record<
    string,
    {
      if?: string
      strategy?: { matrix?: Record<string, unknown> }
      with?: { afterBuild?: string; stepName?: string }
      steps?: {
        name: string
        if?: string
        with?: { script?: string; payload?: string }
        env?: Record<string, string>
      }[]
    }
  >
}

function workflow(name: string): Workflow {
  const file = join(__dirname, '../../.github/workflows', `${name}.yml`)
  return load(readFileSync(file, 'utf8')) as Workflow
}

describe('React 18 release workflow and build-and-test matrix', () => {
  const buildAndTest = workflow('build_and_test')
  const react18Release = workflow('test_react_18_release')
  const retryReact18 = workflow('retry_react_18_test')

  it('keeps Webpack dev/prod on default React without React 18 or matrix.exclude', () => {
    for (const jobName of ['test-dev', 'test-prod']) {
      const job = buildAndTest.jobs[jobName]
      expect(job.strategy?.matrix?.react).toBeUndefined()
      expect(job.strategy?.matrix?.exclude).toBeUndefined()
      expect(job.with?.afterBuild).not.toContain('NEXT_TEST_REACT_VERSION')
    }
  })

  it('gates GitHub Actions React 18 Turbopack jobs to labeled PRs only (not canary)', () => {
    for (const jobName of ['test-turbopack-dev', 'test-turbopack-production']) {
      const job = buildAndTest.jobs[jobName]
      expect(job.strategy?.matrix?.react).toEqual(['18.3.1'])
      expect(job.if).toContain("github.event_name == 'pull_request'")
      expect(job.if).toContain(
        "contains(github.event.pull_request.labels.*.name, 'run-react-18-tests')"
      )
      expect(job.if).not.toContain("github.event_name != 'pull_request'")
    }
  })

  it('runs only Turbopack React 18.3.1 suites on published releases', () => {
    expect(react18Release.on).toMatchObject({
      release: { types: ['published'] },
      workflow_dispatch: null,
    })
    expect(Object.keys(react18Release.jobs)).toEqual([
      'build-native',
      'build-next',
      'fetch-test-timings',
      'test-turbopack-dev',
      'test-turbopack-production',
    ])
    for (const jobName of ['test-turbopack-dev', 'test-turbopack-production']) {
      const job = react18Release.jobs[jobName]
      expect(job.strategy?.matrix?.react).toEqual(['18.3.1'])
      expect(job.with?.afterBuild).toContain('IS_TURBOPACK_TEST=1')
      expect(job.with?.afterBuild).not.toContain('IS_WEBPACK_TEST=1')
    }
  })

  it('wires retry-react-18-tests to test-react-18-release and Slack alerts', () => {
    expect(retryReact18.on).toMatchObject({
      workflow_run: {
        workflows: [react18Release.name],
        types: ['completed'],
      },
    })
    const webhookStep = retryReact18.jobs['report-failure'].steps?.find(
      (step) => step.name === 'send webhook'
    )
    expect(webhookStep?.env?.SLACK_WEBHOOK_URL).toBe(
      '${{ secrets.BROKEN_CANARY_SLACK_WEBHOOK_URL }}'
    )
    expect(webhookStep?.with?.payload).toContain('React 18 tests failed: ')
  })
})

describe.each(['retry-on-failure', 'report-failure'])(
  '%s on a cancelled React 18 release run',
  (job) => {
    const { jobs } = workflow('retry_react_18_test')

    async function checkCancelled(getAnnotations: () => { message: string }[]) {
      const script = jobs[job].steps?.[0]?.with?.script
      expect(script).toBeDefined()
      const outputs: Record<string, string> = {}
      const checkRunIds: string[] = []
      let error: Error | undefined
      try {
        await runInNewContext(`(async () => { ${script} })()`, {
          console: { log() {} },
          context: {
            repo: { owner: 'vercel', repo: 'next.js' },
            payload: {
              workflow_run: {
                name: 'test-react-18-release',
                conclusion: 'cancelled',
                id: 123,
                run_attempt: job === 'retry-on-failure' ? 1 : 3,
              },
            },
          },
          github: {
            paginate: async (
              route: string,
              params: { check_run_id?: string }
            ) => {
              if (route.includes('/annotations')) {
                if (params.check_run_id) {
                  checkRunIds.push(params.check_run_id)
                }
                return getAnnotations()
              }
              return [
                {
                  name: 'test turbopack dev (1/7, 18.3.1) / build',
                  conclusion: 'cancelled',
                  id: 1,
                  check_run_url:
                    'https://api.github.com/repos/vercel/next.js/check-runs/789',
                },
              ]
            },
          },
          core: {
            setOutput(key: string, value: string | boolean) {
              outputs[key] = String(value)
            },
          },
        })
      } catch (err) {
        error = err as Error
      }
      return { outputs, checkRunIds, error }
    }

    const timeout = {
      message: 'The job has exceeded the maximum execution time of 30m0s',
    }

    it('marks timed-out runs for retry or reporting', async () => {
      expect(await checkCancelled(() => [timeout])).toEqual({
        outputs: { timed_out: 'true' },
        checkRunIds: ['789'],
        error: undefined,
      })
    })

    it('ignores manually cancelled runs without a timeout annotation', async () => {
      const { outputs, error } = await checkCancelled(() => [
        { message: 'The operation was canceled.' },
      ])
      expect(error).toBeUndefined()
      expect(outputs).toEqual({})
    })

    it('fails closed when the annotation lookup fails', async () => {
      const { outputs, error } = await checkCancelled(() => {
        throw new Error('lookup failed')
      })
      expect(error?.message).toBe('lookup failed')
      expect(outputs).toEqual({})
    })
  }
)
