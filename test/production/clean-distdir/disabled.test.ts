import { setup } from './setup'

describe('Cleaning distDir', () => {
  const { next, checkFileWrite } = setup()

  describe('disabled write', () => {
    it('should not clean up .next before build start', async () => {
      await next.patchFile(
        'next.config.js',
        `
          module.exports = {
            cleanDistDir: false
          }
        `,
        async () => {
          await checkFileWrite(true)
        }
      )
    })
  })
})
