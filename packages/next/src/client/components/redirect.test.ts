import { getURLFromRedirectError, redirect } from './redirect'
import { isRedirectError } from './redirect-error'

describe('test', () => {
  it('should throw a redirect error', () => {
    try {
      redirect('/dashboard')
      throw new Error('did not throw')
    } catch (err) {
      expect(isRedirectError(err)).toBeTruthy()
      if (!isRedirectError(err)) {
        throw err
      }
      expect(getURLFromRedirectError(err)).toEqual('/dashboard')
    }
  })
})
