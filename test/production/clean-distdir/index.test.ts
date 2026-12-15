import { setup } from './setup'

describe('Cleaning distDir', () => {
  const { checkFileWrite } = setup()

  describe('disabled write', () => {
    it('should clean up .next before build start', async () => {
      await checkFileWrite(false)
    })
  })
})
