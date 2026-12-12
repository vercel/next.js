import { describeCase } from './instrumentation-hook.util'

describe('Instrumentation Hook', () => {
  describeCase('with-edge-page', ({ next }) => {
    it('with-edge-page should run the instrumentation hook', async () => {
      const result = await next.render('/')
      expect(result).toContain('Page Edge instrumentationFinished=edge')
    })
  })

  describeCase('with-node-page', ({ next }) => {
    it('with-node-page should run the instrumentation hook', async () => {
      const result = await next.render('/')
      expect(result).toContain('Page Node instrumentationFinished=nodejs')
    })
  })

  describeCase('with-async-node-page', ({ next }) => {
    it('with-async-node-page should run the instrumentation hook', async () => {
      const result = await next.render('/')
      expect(result).toContain('Page Node instrumentationFinished=nodejs')
    })
  })

  describeCase('with-async-edge-page', ({ next }) => {
    it('with-async-edge-page should run the instrumentation hook', async () => {
      const result = await next.render('/')
      expect(result).toContain('Page Edge instrumentationFinished=edge')
    })
  })
})
