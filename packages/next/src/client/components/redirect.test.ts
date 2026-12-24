import { getURLFromRedirectError, redirect } from './redirect'
import { isRedirectError, type RedirectError } from './redirect-error'

describe('test', () => {
  it('should throw a redirect error', () => {
    try {
      redirect('/dashboard')
      throw new Error('did not throw')
    } catch (err) {
      expect(isRedirectError(err)).toBeTruthy()
      expect(getURLFromRedirectError(err as RedirectError)).toEqual(
        '/dashboard'
      )
    }
  })
})
