import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('parallel-routes-catchall-sibling-group', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('renders sibling route group and ungrouped pages alongside a grouped slot catch-all', async () => {
    const homeRes = await next.fetch('/')
    expect(homeRes.status).toBe(200)
    const $home = await next.render$('/')
    expect($home('h1').text()).toBe('Feed home')
    expect($home('#modal-default').text()).toBe('Modal default')

    const photoRes = await next.fetch('/photo/1')
    expect(photoRes.status).toBe(200)
    const $photo = await next.render$('/photo/1')
    expect($photo('h1').text()).toBe('Full photo page')
    expect($photo('#modal-catchall').text()).toBe('Modal cleared')

    const aboutRes = await next.fetch('/about')
    expect(aboutRes.status).toBe(200)
    const $about = await next.render$('/about')
    expect($about('#other-layout h1').text()).toBe('Sibling group about page')
    expect($about('#modal-catchall').length).toBe(0)

    const loginRes = await next.fetch('/login')
    expect(loginRes.status).toBe(200)
    const $login = await next.render$('/login')
    expect($login('h1').text()).toBe('Login page')
    expect($login('#modal-catchall').length).toBe(0)

    const apiRes = await next.fetch('/api/ping')
    expect(apiRes.status).toBe(200)
    expect(await apiRes.json()).toEqual({ ok: true })

    const missingRes = await next.fetch('/does-not-exist')
    expect(missingRes.status).toBe(404)

    expect(next.cliOutput).not.toContain('do not match any complete route')
  })

  it('keeps intercepting routes working and navigates cleanly to sibling route groups', async () => {
    const browser = await next.browser('/')

    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Feed home')
    })

    await browser.elementByCss('#open-photo').click()
    await retry(async () => {
      expect(await browser.elementByCss('#photo-modal h2').text()).toBe(
        'Photo modal'
      )
    })

    await browser.elementByCss('#modal-to-about').click()
    await retry(async () => {
      expect(await browser.elementByCss('#other-layout h1').text()).toBe(
        'Sibling group about page'
      )
    })
  })
})
