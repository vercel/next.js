import type { NextInstance } from 'e2e-utils'
import { retry } from 'next-test-utils'

export function registerNestedNavigationTests(next: NextInstance) {
  describe('nested navigation', () => {
    it('should navigate to nested pages', async () => {
      const browser = await next.browser('/nested-navigation')
      expect(await browser.elementByCss('h1').text()).toBe('Home')

      const pages = [
        ['Electronics', ['Phones', 'Tablets', 'Laptops']],
        ['Clothing', ['Tops', 'Shorts', 'Shoes']],
        ['Books', ['Fiction', 'Biography', 'Education']],
      ] as const

      for (const [category, subCategories] of pages) {
        expect(
          await browser
            .elementByCss(
              `a[href="/nested-navigation/${category.toLowerCase()}"]`
            )
            .click()
            .waitForElementByCss(`#all-${category.toLowerCase()}`)
            .text()
        ).toBe(`All ${category}`)

        for (const subcategory of subCategories) {
          expect(
            await browser
              .elementByCss(
                `a[href="/nested-navigation/${category.toLowerCase()}/${subcategory.toLowerCase()}"]`
              )
              .click()
              .waitForElementByCss(`#${subcategory.toLowerCase()}`)
              .text()
          ).toBe(`${subcategory}`)
        }
      }
    })

    it('should load chunks correctly without double encoding of url', async () => {
      const browser = await next.browser('/router')

      await browser
        .elementByCss('#dynamic-link')
        .click()
        .waitForElementByCss('#dynamic-gsp-content')

      expect(await browser.elementByCss('#dynamic-gsp-content').text()).toBe(
        'slug:1'
      )
    })
  })

  describe('navigations when attaching a Proxy to `window.Promise`', () => {
    it('should navigate without issue', async () => {
      const browser = await next.browser('/nested-navigation')
      await browser.eval(`window.Promise = new Proxy(window.Promise, {})`)

      expect(await browser.elementByCss('h1').text()).toBe('Home')

      const pages = [
        ['Electronics', ['Phones', 'Tablets', 'Laptops']],
        ['Clothing', ['Tops', 'Shorts', 'Shoes']],
        ['Books', ['Fiction', 'Biography', 'Education']],
        ['Shoes', []],
      ] as const

      for (const [category, subCategories] of pages) {
        expect(
          await browser
            .elementByCss(
              `a[href="/nested-navigation/${category.toLowerCase()}"]`
            )
            .click()
            .waitForElementByCss(`#all-${category.toLowerCase()}`)
            .text()
        ).toBe(`All ${category}`)

        for (const subcategory of subCategories) {
          expect(
            await browser
              .elementByCss(
                `a[href="/nested-navigation/${category.toLowerCase()}/${subcategory.toLowerCase()}"]`
              )
              .click()
              .waitForElementByCss(`#${subcategory.toLowerCase()}`)
              .text()
          ).toBe(`${subcategory}`)
        }
      }
    })
  })

  describe('navigating to dynamic params & changing the casing', () => {
    it('should load the page correctly', async () => {
      const browser = await next.browser('/dynamic-param-casing-change')

      // note the casing here capitalizes `ParamA`
      await browser
        .elementByCss("[href='/dynamic-param-casing-change/ParamA']")
        .click()

      // Dev compiles each target route on demand. Wait for the destination to
      // render, because a slow compile can exceed retry()'s 3s default.

      // note the `paramA` casing has now changed
      await browser
        .waitForElementByCss(
          "[href='/dynamic-param-casing-change/paramA/noParam']"
        )
        .click()

      await browser.waitForElementByCss('#no-param-page')
      expect(await browser.elementByCss('body').text()).toContain(
        'noParam page'
      )

      await browser.back()

      await browser
        .elementByCss("[href='/dynamic-param-casing-change/paramA/paramB']")
        .click()

      await browser.waitForElementByCss('#param-b-page')
      expect(await browser.elementByCss('body').text()).toContain(
        '[paramB] page'
      )
    })
  })

  describe('useRouter identity between navigations', () => {
    it('should preserve identity when navigating to the same page', async () => {
      const browser = await next.browser('/use-router/same-page')

      expect(await browser.elementByCss('#count-from-server').text()).toBe('0')
      expect(
        await browser.elementByCss('#count-from-client-state').text()
      ).toBe('0')
      expect(await browser.elementByCss('#router-change-count').text()).toBe(
        '0'
      )

      for (let i = 1; i <= 3; i++) {
        await browser.elementByCss('#trigger-push').click()
        await retry(async () => {
          expect(await browser.elementByCss('#count-from-server').text()).toBe(
            `${i}`
          )
          // the client state is independent from the count we keep in the queryparam.
          // we expect it to stay mounted and thus keep its own count.
          // if it was getting unmounted, then its count of router changes would always stay at 0.
          expect(
            await browser.elementByCss('#count-from-client-state').text()
          ).toBe(`${i}`)
          expect(
            await browser.elementByCss('#router-change-count').text()
          ).toBe('0')
        })
      }
    })

    it('should preserve identity when navigating between different pages', async () => {
      const browser = await next.browser('/use-router/shared-layout/one')

      expect(await browser.elementByCss('h1').text()).toBe('One')
      expect(
        await browser.elementByCss('#count-from-client-state').text()
      ).toBe('0')
      expect(await browser.elementByCss('#router-change-count').text()).toBe(
        '0'
      )

      for (let i = 1; i <= 3; i++) {
        await browser.elementByCss('#trigger-push').click()
        await retry(async () => {
          expect(await browser.elementByCss('h1').text()).toBe(
            i % 2 === 0 ? 'One' : 'Two'
          )
          // we expect the client part to stay mounted and thus keep its own count.
          // if it was getting unmounted, then its count of router changes would always be 0.
          expect(
            await browser.elementByCss('#count-from-client-state').text()
          ).toBe(`${i}`)
          expect(
            await browser.elementByCss('#router-change-count').text()
          ).toBe('0')
        })
      }
    })
  })
}
