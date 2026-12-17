import fs from 'node:fs'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// `experimental.workflows` is Turbopack-only (Webpack/Rspack throw at startup).
const isTurbopack = Boolean(process.env.IS_TURBOPACK_TEST)

;(isTurbopack ? describe : describe.skip)(
  'first-class experimental.workflows',
  () => {
    const { next, isNextDev, isNextStart } = nextTestSetup({
      files: __dirname,
      dependencies: {
        workflow: '5.10.1',
        '@workflow/serde': '5.0.1',
      },
    })

    it('runs multi-step workflows with nested step closures, custom serde classes, node:crypto in steps, and barrel tree-shaking', async () => {
      const res = await next.fetch('/api/order', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ord_e2e', amount: 200, discountPct: 10 }),
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.runId).toMatch(/^wrun_/)
      expect(data.result).toEqual({
        id: 'ord_e2e',
        finalAmount: 185,
        formatted: 'ord_e2e:185USD',
        receipt: expect.stringMatching(/^rcpt_[0-9a-f]{12}$/),
      })
    })

    it('pauses and resumes a workflow via virtual webhook route', async () => {
      const startRes = await next.fetch('/api/approval/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approver: 'e2e-bot' }),
      })
      expect(startRes.status).toBe(200)
      const { runId } = await startRes.json()
      expect(runId).toMatch(/^wrun_/)

      // Wait for the workflow to register its webhook token.
      let token = ''
      await retry(async () => {
        const statusRes = await next.fetch(
          `/api/approval/status?runId=${encodeURIComponent(runId)}`
        )
        expect(statusRes.status).toBe(200)
        const data = await statusRes.json()
        expect(typeof data.token).toBe('string')
        expect(data.token.length).toBeGreaterThan(0)
        token = data.token
      })

      const hookRes = await next.fetch(
        `/.well-known/workflow/v1/webhook/${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true, by: 'e2e-bot' }),
        }
      )
      expect(hookRes.status).toBe(202)

      await retry(async () => {
        const statusRes = await next.fetch(
          `/api/approval/status?runId=${encodeURIComponent(runId)}`
        )
        expect(statusRes.status).toBe(200)
        const data = await statusRes.json()
        expect(data).toEqual({
          status: 'completed',
          result: {
            token,
            approved: true,
            by: 'e2e-bot',
          },
        })
      })
    })

    it('returns 404 for unknown webhook tokens', async () => {
      const unknownRes = await next.fetch(
        '/.well-known/workflow/v1/webhook/nonexistent_token_e2e',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }
      )
      expect(unknownRes.status).toBe(404)
    })

    it('does not pollute app/.well-known on disk', () => {
      expect(fs.existsSync(path.join(next.testDir, 'app', '.well-known'))).toBe(
        false
      )
    })

    if (isNextStart) {
      it('emits queue/v2beta trigger in functions-config-manifest, workflows-manifest, and traces QuickJS assets', () => {
        const functionsManifest = JSON.parse(
          fs.readFileSync(
            path.join(
              next.testDir,
              '.next/server/functions-config-manifest.json'
            ),
            'utf8'
          )
        )
        expect(
          functionsManifest.functions['/.well-known/workflow/v1/flow']
        ).toEqual({
          runtime: 'nodejs',
          experimentalTriggers: [
            {
              type: 'queue/v2beta',
              topic: '__wkf_workflow_*',
              consumer: 'default',
              retryAfterSeconds: 5,
              initialDelaySeconds: 0,
            },
          ],
        })

        const workflowsManifest = JSON.parse(
          fs.readFileSync(
            path.join(next.testDir, '.next/diagnostics/workflows-manifest.json'),
            'utf8'
          )
        )
        expect(Object.keys(workflowsManifest.workflows).length).toBeGreaterThan(
          0
        )
        expect(Object.keys(workflowsManifest.steps).length).toBeGreaterThan(0)
        expect(Object.keys(workflowsManifest.classes).length).toBeGreaterThan(0)

        const nft = JSON.parse(
          fs.readFileSync(
            path.join(
              next.testDir,
              '.next/server/app/.well-known/workflow/v1/flow/route.js.nft.json'
            ),
            'utf8'
          )
        )
        expect(
          nft.files.some((f: string) => f.includes('quickjs-assets'))
        ).toBe(true)
        const vmBundleRel = nft.files.find((f: string) =>
          f.includes('workflow-vm-')
        )
        expect(vmBundleRel).toBeDefined()
        expect(
          fs.existsSync(
            path.resolve(
              path.join(
                next.testDir,
                '.next/server/app/.well-known/workflow/v1/flow'
              ),
              vmBundleRel
            )
          )
        ).toBe(true)
      })
    }

    if (isNextDev) {
      it('hot-reloads edits to both "use workflow" and "use step" functions', async () => {
        await next.patchFile(
          'workflows/order-workflow.ts',
          (content) => content.replace('safeAdd(2, 3)', 'safeAdd(7, 3)'),
          async () => {
            await retry(async () => {
              const res = await next.fetch('/api/order', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  id: 'ord_hmr_wf',
                  amount: 200,
                  discountPct: 10,
                }),
              })
              expect(res.status).toBe(200)
              const data = await res.json()
              expect(data.result.finalAmount).toBe(190)
            })
          }
        )

        await next.patchFile(
          'workflows/order-steps.ts',
          (content) => content.replace('`rcpt_${hash}`', '`rcpt_hmr_${hash}`'),
          async () => {
            await retry(async () => {
              const res = await next.fetch('/api/order', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  id: 'ord_hmr_step',
                  amount: 200,
                  discountPct: 10,
                }),
              })
              expect(res.status).toBe(200)
              const data = await res.json()
              expect(data.result.receipt).toMatch(/^rcpt_hmr_[0-9a-f]{12}$/)
            })
          }
        )
      })
    }
  }
)
