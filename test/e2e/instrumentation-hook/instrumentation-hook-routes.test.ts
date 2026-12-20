import { describeCase } from './instrumentation-hook.util'

describe('Instrumentation Hook', () => {
  describeCase('with-edge-api', ({ next }) => {
    it('with-edge-api should run the instrumentation hook', async () => {
      const result = await next.render('/api')
      expect(result).toContain('API Edge instrumentationFinished=edge')
    })
  })

  describeCase('with-node-api', ({ next }) => {
    it('with-node-api should run the instrumentation hook', async () => {
      const result = await next.render('/api')
      expect(result).toContain('API Node instrumentationFinished=nodejs')
    })
  })

  describeCase('with-async-node-app-route', ({ next }) => {
    it('with-async-node-app-route should run the instrumentation hook before the app-route handler', async () => {
      const result = await next.render('/api/check')
      expect(result).toContain('API Node instrumentationFinished=nodejs')
    })
  })
})
