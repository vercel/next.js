import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'

function workflow(name: string) {
  const file = join(__dirname, '../../.github/workflows', `${name}.yml`)
  return load(readFileSync(file, 'utf8')) as {
    jobs: Record<
      string,
      { steps: { name: string; if?: string; with?: { script: string } }[] }
    >
  }
}

const marker = workflow('build_reusable').jobs.build.steps.find((step) =>
  step.if?.includes('steps.after-build.outputs.webpack_failed')
)
const { jobs } = workflow('retry_test')

// Exercise the actual github-script step without rerunning jobs or paging Slack.
describe.each(['retry-on-failure', 'report-failure'])('%s on canary', (job) => {
  async function checkSwitchyard(markerConclusion: 'success' | 'skipped') {
    const script = jobs[job].steps[0].with.script
    const outputs: Record<string, string> = {}
    await runInNewContext(`(async () => { ${script} })()`, {
      context: {
        repo: { owner: 'vercel', repo: 'next.js' },
        payload: {
          workflow_run: {
            name: 'build-and-test',
            id: 123,
            run_attempt: job === 'retry-on-failure' ? 1 : 3,
          },
        },
      },
      github: {
        paginate: async () => [
          { name: 'thank you, next', conclusion: 'success' },
          {
            name: 'test switchyard prod (1/2) / build',
            conclusion: 'failure',
            steps: [{ name: marker.name, conclusion: markerConclusion }],
          },
        ],
      },
      core: {
        setOutput(key: string, value: string | boolean) {
          outputs[key] = String(value)
        },
      },
    })
    return outputs
  }

  it('acts on a webpack failure even when the required check passed', async () => {
    expect(await checkSwitchyard('success')).toMatchObject({
      skip: 'false',
      title_prefix: 'Webpack tests failed: ',
    })
  })

  it('ignores a non-webpack failure in the same optional job', async () => {
    expect(await checkSwitchyard('skipped')).toEqual({ skip: 'true' })
  })
})

describe.each(['retry-on-failure', 'report-failure'])(
  '%s on a cancelled canary run',
  (job) => {
    async function checkCancelled(
      getAnnotations: () => { message: string }[],
      requiredConclusion = 'failure'
    ) {
      const script = jobs[job].steps[0].with.script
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
                name: 'build-and-test',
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
                checkRunIds.push(params.check_run_id)
                return getAnnotations()
              }
              return [
                { name: 'thank you, next', conclusion: requiredConclusion },
                {
                  name: 'test dev (1/10) / build',
                  conclusion: 'cancelled',
                  id: 1,
                  check_run_url:
                    'https://api.github.com/repos/vercel/next.js/check-runs/456',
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
        error = err
      }
      return { outputs, checkRunIds, error }
    }

    const timeout = {
      message: 'The job has exceeded the maximum execution time of 30m0s',
    }

    it('acts when a job timed out', async () => {
      expect(await checkCancelled(() => [timeout])).toEqual({
        outputs: { skip: 'false' },
        checkRunIds: ['456'],
        error: undefined,
      })
    })

    it('ignores a run without a timed-out job', async () => {
      const { outputs, error } = await checkCancelled(() => [
        { message: 'The operation was canceled.' },
      ])
      expect(error).toBeUndefined()
      expect(outputs).toEqual({ skip: 'true' })
    })

    it('ignores a timeout when the required check passed', async () => {
      const { outputs, error } = await checkCancelled(
        () => [timeout],
        'success'
      )
      expect(error).toBeUndefined()
      expect(outputs).toEqual({ skip: 'true' })
    })

    it('ignores the run when the annotation lookup fails', async () => {
      const { outputs, error } = await checkCancelled(() => {
        throw new Error('lookup failed')
      })
      expect(error?.message).toBe('lookup failed')
      expect(outputs).toEqual({ skip: 'true' })
    })
  }
)
