import {
  getRedirectError,
  getRedirectStatusCodeFromError,
  getRedirectTypeFromError,
  getURLFromRedirectError,
  redirect,
} from './redirect'
import { isRedirectError } from './redirect-error'
import { RedirectStatusCode } from './redirect-status-code'

describe('test', () => {
  it('should throw a redirect error', () => {
    try {
      redirect('/dashboard')
      throw new Error('did not throw')
    } catch (err: any) {
      expect(isRedirectError(err)).toBeTruthy()
      expect(getURLFromRedirectError(err)).toEqual('/dashboard')
    }
  })

  it('should recognize every RedirectStatusCode member and reject unknown status codes', () => {
    const statusCodes = Object.values(RedirectStatusCode).filter(
      (v): v is RedirectStatusCode => typeof v === 'number'
    )
    expect(statusCodes.length).toBeGreaterThan(0)

    for (const statusCode of statusCodes) {
      for (const type of ['replace', 'push'] as const) {
        const err = getRedirectError('/path;with=semicolon', type, statusCode)
        expect(isRedirectError(err)).toBe(true)
        expect(getURLFromRedirectError(err)).toBe('/path;with=semicolon')
        expect(getRedirectTypeFromError(err)).toBe(type)
        expect(getRedirectStatusCodeFromError(err)).toBe(statusCode)
      }
    }

    const invalid = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;replace;/dashboard;302;',
    })
    expect(isRedirectError(invalid)).toBe(false)
  })
})
