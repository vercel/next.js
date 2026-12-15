import cheerio from 'cheerio'
import validateHTML from 'html-validator'
import { nextTestSetup, isNextDev } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('Image Component Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  let dpl: string
  beforeAll(() => {
    dpl = next.getDeploymentIdQuery(true)
  })

  async function getComputed(browser, id, prop) {
    const val = await browser.eval(`document.getElementById('${id}').${prop}`)
    if (typeof val === 'number') {
      return val
    }
    if (typeof val === 'string') {
      const v = parseInt(val, 10)
      if (isNaN(v)) {
        return val
      }
      return v
    }
    return null
  }

  async function getComputedStyle(browser, id, prop) {
    return browser.eval(
      `window.getComputedStyle(document.getElementById('${id}')).getPropertyValue('${prop}')`
    )
  }

  async function getSrc(browser, id) {
    const src = await browser.elementById(id).getAttribute('src')
    if (src) {
      const url = new URL(src, next.url)
      return url.href.slice(url.origin.length)
    }
  }

  function getRatio(width, height) {
    return height / width
  }

  it('should work when using flexbox', async () => {
    const browser = await next.browser('/flex')
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').width`
      )
      expect(result).toBeGreaterThan(0)
    })
  })

  it('should work with layout-fixed so resizing window does not resize image', async () => {
    const browser = await next.browser('/layout-fixed')
    const width = 1200
    const height = 700
    const delta = 250
    const id = 'fixed1'

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })
    expect(await browser.elementById(id).getAttribute('srcset')).toBe(
      `/_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1x, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 2x`
    )
    expect(await browser.elementById(id).getAttribute('sizes')).toBeFalsy()
    await browser.setDimensions({
      width: width + delta,
      height: height + delta,
    })
    expect(await getComputed(browser, id, 'width')).toBe(width)
    expect(await getComputed(browser, id, 'height')).toBe(height)
    await browser.setDimensions({
      width: width - delta,
      height: height - delta,
    })
    expect(await getComputed(browser, id, 'width')).toBe(width)
    expect(await getComputed(browser, id, 'height')).toBe(height)
  })

  it('should work with layout-intrinsic so resizing window maintains image aspect ratio', async () => {
    const browser = await next.browser('/layout-intrinsic')
    const width = 1200
    const height = 700
    const delta = 250
    const id = 'intrinsic1'

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })
    expect(await browser.elementById(id).getAttribute('srcset')).toBe(
      `/_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1x, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 2x`
    )
    expect(await browser.elementById(id).getAttribute('sizes')).toBeFalsy()
    await browser.setDimensions({
      width: width + delta,
      height: height + delta,
    })
    expect(await getComputed(browser, id, 'width')).toBe(width)
    expect(await getComputed(browser, id, 'height')).toBe(height)
    await browser.setDimensions({
      width: width - delta,
      height: height - delta,
    })
    const newWidth = await getComputed(browser, id, 'width')
    const newHeight = await getComputed(browser, id, 'height')
    expect(newWidth).toBeLessThan(width)
    expect(newHeight).toBeLessThan(height)
    expect(getRatio(newWidth, newHeight)).toBeCloseTo(
      getRatio(width, height),
      1
    )
  })

  it('should work with layout-responsive so resizing window maintains image aspect ratio', async () => {
    const browser = await next.browser('/layout-responsive')
    const width = 1200
    const height = 700
    const delta = 250
    const id = 'responsive1'

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })
    expect(await browser.elementById(id).getAttribute('srcset')).toBe(
      `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
    )
    expect(await browser.elementById(id).getAttribute('sizes')).toBe('100vw')
    await browser.setDimensions({
      width: width + delta,
      height: height + delta,
    })
    expect(await getComputed(browser, id, 'width')).toBeGreaterThan(width)
    expect(await getComputed(browser, id, 'height')).toBeGreaterThan(height)
    await browser.setDimensions({
      width: width - delta,
      height: height - delta,
    })
    const newWidth = await getComputed(browser, id, 'width')
    const newHeight = await getComputed(browser, id, 'height')
    expect(newWidth).toBeLessThan(width)
    expect(newHeight).toBeLessThan(height)
    expect(getRatio(newWidth, newHeight)).toBeCloseTo(
      getRatio(width, height),
      1
    )
  })

  it('should work with layout-fill to fill the parent but NOT stretch with viewport', async () => {
    const browser = await next.browser('/layout-fill')
    const width = 600
    const height = 350
    const delta = 150
    const id = 'fill1'

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })
    expect(await browser.elementById(id).getAttribute('srcset')).toBe(
      `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
    )
    expect(await browser.elementById(id).getAttribute('sizes')).toBe('100vw')
    await browser.setDimensions({
      width: width + delta,
      height: height + delta,
    })
    expect(await getComputed(browser, id, 'width')).toBe(width)
    expect(await getComputed(browser, id, 'height')).toBe(height)
    await browser.setDimensions({
      width: width - delta,
      height: height - delta,
    })
    const newWidth = await getComputed(browser, id, 'width')
    const newHeight = await getComputed(browser, id, 'height')
    expect(newWidth).toBe(width)
    expect(newHeight).toBe(height)
    expect(getRatio(newWidth, newHeight)).toBeCloseTo(
      getRatio(width, height),
      1
    )
  })

  it('should work with layout-fill to fill the parent and stretch with viewport', async () => {
    const browser = await next.browser('/layout-fill')
    const id = 'fill2'
    const width = await getComputed(browser, id, 'width')
    const height = await getComputed(browser, id, 'height')
    await browser.eval(`document.getElementById("${id}").scrollIntoView()`)

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })

    await retry(async () => {
      const srcset = await browser.eval(
        `document.querySelector('#${id}').getAttribute('srcset')`
      )
      expect(srcset).toBe(
        `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
      )
    })

    expect(await browser.elementById(id).getAttribute('sizes')).toBe('100vw')
    expect(await getComputed(browser, id, 'width')).toBe(width)
    expect(await getComputed(browser, id, 'height')).toBe(height)
    const delta = 150
    const largeWidth = Number(width) + delta
    const largeHeight = Number(height) + delta
    await browser.setDimensions({
      width: largeWidth,
      height: largeHeight,
    })
    expect(await getComputed(browser, id, 'width')).toBe(largeWidth)
    expect(await getComputed(browser, id, 'height')).toBe(largeHeight)
    const smallWidth = Number(width) - delta
    const smallHeight = Number(height) - delta
    await browser.setDimensions({
      width: smallWidth,
      height: smallHeight,
    })
    expect(await getComputed(browser, id, 'width')).toBe(smallWidth)
    expect(await getComputed(browser, id, 'height')).toBe(smallHeight)

    const objectFit = await browser.eval(
      `document.getElementById("${id}").style.objectFit`
    )
    const objectPosition = await browser.eval(
      `document.getElementById("${id}").style.objectPosition`
    )
    expect(objectFit).toBe('cover')
    expect(objectPosition).toBe('left center')
    await browser.eval(`document.getElementById("fill3").scrollIntoView()`)
    await retry(async () => {
      const srcset = await browser.eval(
        `document.querySelector('#fill3').getAttribute('srcset')`
      )
      expect(srcset).toBe(
        `/_next/image?url=%2Fwide.png&w=256&q=75${dpl} 256w, /_next/image?url=%2Fwide.png&w=384&q=75${dpl} 384w, /_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
      )
    })

    await browser.eval(`document.getElementById("fill4").scrollIntoView()`)
    await retry(async () => {
      const srcset = await browser.eval(
        `document.querySelector('#fill4').getAttribute('srcset')`
      )
      expect(srcset).toBe(
        `/_next/image?url=%2Fwide.png&w=32&q=75${dpl} 32w, /_next/image?url=%2Fwide.png&w=48&q=75${dpl} 48w, /_next/image?url=%2Fwide.png&w=64&q=75${dpl} 64w, /_next/image?url=%2Fwide.png&w=96&q=75${dpl} 96w, /_next/image?url=%2Fwide.png&w=128&q=75${dpl} 128w, /_next/image?url=%2Fwide.png&w=256&q=75${dpl} 256w, /_next/image?url=%2Fwide.png&w=384&q=75${dpl} 384w, /_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
      )
    })
  })

  it('should work with sizes and automatically use layout-responsive', async () => {
    const browser = await next.browser('/sizes')
    const width = 1200
    const height = 700
    const delta = 250
    const id = 'sizes1'

    await retry(async () => {
      expect(await getSrc(browser, id)).toBe(
        `/_next/image?url=%2Fwide.png&w=3840&q=75${dpl}`
      )
    })
    expect(await browser.elementById(id).getAttribute('srcset')).toBe(
      `/_next/image?url=%2Fwide.png&w=32&q=75${dpl} 32w, /_next/image?url=%2Fwide.png&w=48&q=75${dpl} 48w, /_next/image?url=%2Fwide.png&w=64&q=75${dpl} 64w, /_next/image?url=%2Fwide.png&w=96&q=75${dpl} 96w, /_next/image?url=%2Fwide.png&w=128&q=75${dpl} 128w, /_next/image?url=%2Fwide.png&w=256&q=75${dpl} 256w, /_next/image?url=%2Fwide.png&w=384&q=75${dpl} 384w, /_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
    )
    expect(await browser.elementById(id).getAttribute('sizes')).toBe(
      '(max-width: 2048px) 1200px, 3840px'
    )
    await browser.setDimensions({
      width: width + delta,
      height: height + delta,
    })
    expect(await getComputed(browser, id, 'width')).toBeGreaterThan(width)
    expect(await getComputed(browser, id, 'height')).toBeGreaterThan(height)
    await browser.setDimensions({
      width: width - delta,
      height: height - delta,
    })
    const newWidth = await getComputed(browser, id, 'width')
    const newHeight = await getComputed(browser, id, 'height')
    expect(newWidth).toBeLessThan(width)
    expect(newHeight).toBeLessThan(height)
    expect(getRatio(newWidth, newHeight)).toBeCloseTo(
      getRatio(width, height),
      1
    )
  })

  it('should handle the styles prop appropriately', async () => {
    const browser = await next.browser('/style-prop')

    expect(await browser.elementById('with-styles').getAttribute('style')).toBe(
      'border-radius:10px;padding:0;position:absolute;top:0;left:0;bottom:0;right:0;box-sizing:border-box;border:none;margin:auto;display:block;width:0;height:0;min-width:100%;max-width:100%;min-height:100%;max-height:100%'
    )
    expect(
      await browser
        .elementById('with-overlapping-styles-intrinsic')
        .getAttribute('style')
    ).toBe(
      'width:0;border-radius:10px;margin:auto;position:absolute;top:0;left:0;bottom:0;right:0;box-sizing:border-box;padding:0;border:none;display:block;height:0;min-width:100%;max-width:100%;min-height:100%;max-height:100%'
    )

    expect(
      await browser
        .elementById('without-styles-responsive')
        .getAttribute('style')
    ).toBe(
      'position:absolute;top:0;left:0;bottom:0;right:0;box-sizing:border-box;padding:0;border:none;margin:auto;display:block;width:0;height:0;min-width:100%;max-width:100%;min-height:100%;max-height:100%'
    )

    if (isNextDev) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      expect(warnings).toMatch(
        /Image with src \/test.png is assigned the following styles, which are overwritten by automatically-generated styles: padding/gm
      )
      expect(warnings).toMatch(
        /Image with src \/test.jpg is assigned the following styles, which are overwritten by automatically-generated styles: width, margin/gm
      )
      expect(warnings).not.toMatch(
        /Image with src \/test.webp is assigned the following styles/gm
      )
    }
  })

  it('should correctly ignore prose styles', async () => {
    const browser = await next.browser('/prose')

    const id = 'prose-image'

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById(${JSON.stringify(id)}).naturalWidth`
      )
      expect(result).toBeGreaterThan(0)
    })

    await new Promise((resolve) => setTimeout(resolve, 1000))

    const computedWidth = await getComputed(browser, id, 'width')
    const computedHeight = await getComputed(browser, id, 'height')
    expect(getRatio(computedWidth, computedHeight)).toBeCloseTo(1, 1)
  })

  it('should apply style inheritance for img elements but not wrapper elements', async () => {
    const browser = await next.browser('/style-inheritance')

    await browser.eval(
      `document.querySelector("footer").scrollIntoView({behavior: "smooth"})`
    )

    const imagesWithIds = await browser.eval(`
      function foo() {
        const imgs = document.querySelectorAll("img[id]");
        for (let img of imgs) {
          const br = window.getComputedStyle(img).getPropertyValue("border-radius");
          if (!br) return 'no-border-radius';
          if (br !== '139px') return br;
        }
        return true;
      }()
    `)
    expect(imagesWithIds).toBe(true)

    const allSpans = await browser.eval(`
      function foo() {
        const spans = document.querySelectorAll("span");
        for (let span of spans) {
          const m = window.getComputedStyle(span).getPropertyValue("margin");
          if (m && m !== '0px') return m;
        }
        return false;
      }()
    `)
    expect(allSpans).toBe(false)
  })

  it('should apply filter style after image loads', async () => {
    const browser = await next.browser('/style-filter')
    await retry(async () => {
      const src = await getSrc(browser, 'img-plain')
      expect(src).toMatch(/^\/_next\/image/)
    })
    await retry(async () => {
      const src = await getSrc(browser, 'img-blur')
      expect(src).toMatch(/^\/_next\/image/)
    })
    await new Promise((resolve) => setTimeout(resolve, 1000))

    expect(await getComputedStyle(browser, 'img-plain', 'filter')).toBe(
      'opacity(0.5)'
    )
    expect(
      await getComputedStyle(browser, 'img-plain', 'background-size')
    ).toBe('30%')
    expect(
      await getComputedStyle(browser, 'img-plain', 'background-image')
    ).toMatch('iVBORw0KGgo=')
    expect(
      await getComputedStyle(browser, 'img-plain', 'background-position')
    ).toBe('1px 2px')

    expect(await getComputedStyle(browser, 'img-blur', 'filter')).toBe(
      'opacity(0.5)'
    )
    expect(await getComputedStyle(browser, 'img-blur', 'background-size')).toBe(
      '30%'
    )
    expect(
      await getComputedStyle(browser, 'img-blur', 'background-image')
    ).toMatch('iVBORw0KGgo=')
    expect(
      await getComputedStyle(browser, 'img-blur', 'background-position')
    ).toBe('1px 2px')
  })

  it('should emit image for next/dynamic with non ssr case', async () => {
    const browser = await next.browser('/dynamic-static-img')
    const img = await browser.elementById('dynamic-loaded-static-jpg')
    const src = await img.getAttribute('src')
    const res = await next.fetch(src)
    expect(res.status).toBe(200)
  })

  if (!isNextDev) {
    it('should correctly rotate image', async () => {
      const browser = await next.browser('/rotated')

      const id = 'exif-rotation-image'

      await retry(async () => {
        const result = await browser.eval(
          `document.getElementById(${JSON.stringify(id)}).naturalWidth`
        )
        expect(result).toBeGreaterThan(0)
      })

      await new Promise((resolve) => setTimeout(resolve, 1000))

      const computedWidth = await getComputed(browser, id, 'width')
      const computedHeight = await getComputed(browser, id, 'height')
      expect(getRatio(computedWidth, computedHeight)).toBeCloseTo(0.5625, 1)
    })
  }

  it('should have blurry placeholder when enabled', async () => {
    const html = await next.render('/blurry-placeholder')
    const $html = cheerio.load(html)

    $html('noscript > img').attr('id', 'unused')

    expect($html('#blurry-placeholder')[0].attribs.style).toContain(
      `background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='400' height='400' viewBox='0 0 400 400'%3E%3Cfilter id='blur' filterUnits='userSpaceOnUse' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20' edgeMode='duplicate' /%3E%3CfeComponentTransfer%3E%3CfeFuncA type='discrete' tableValues='1 1' /%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Cimage filter='url(%23blur)' href='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMDAwMDAwQEBAQFBQUFBQcHBgYHBwsICQgJCAsRCwwLCwwLEQ8SDw4PEg8bFRMTFRsfGhkaHyYiIiYwLTA+PlT/wAALCAAKAAoBAREA/8QAMwABAQEAAAAAAAAAAAAAAAAAAAcJEAABAwUAAwAAAAAAAAAAAAAFAAYRAQMEEyEVMlH/2gAIAQEAAD8Az1bLPaxhiuk0QdeCOLDtHixN2dmd2bsc5FPX7VTREX//2Q==' x='0' y='0' height='100%25' width='100%25'/%3E%3C/svg%3E")`
    )

    expect($html('#blurry-placeholder')[0].attribs.style).toContain(
      `background-position:0% 0%`
    )

    expect(
      $html('#blurry-placeholder-tall-centered')[0].attribs.style
    ).toContain(`background-position:center`)

    expect($html('#blurry-placeholder-with-lazy')[0].attribs.style).toContain(
      `background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='400' height='400' viewBox='0 0 400 400'%3E%3Cfilter id='blur' filterUnits='userSpaceOnUse' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20' edgeMode='duplicate' /%3E%3CfeComponentTransfer%3E%3CfeFuncA type='discrete' tableValues='1 1' /%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Cimage filter='url(%23blur)' href='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMDAwMDAwQEBAQFBQUFBQcHBgYHBwsICQgJCAsRCwwLCwwLEQ8SDw4PEg8bFRMTFRsfGhkaHyYiIiYwLTA+PlT/wAALCAAKAAoBAREA/8QAMwABAQEAAAAAAAAAAAAAAAAAAAcJEAABAwUAAwAAAAAAAAAAAAAFAAYRAQMEEyEVMlH/2gAIAQEAAD8Az1bLPaxhiuk0QdeCOLDtHixN2dmd2bsc5FPX7VTREX//2Q==' x='0' y='0' height='100%25' width='100%25'/%3E%3C/svg%3E")`
    )
  })

  it('should not use blurry placeholder for <noscript> image', async () => {
    const html = await next.render('/blurry-placeholder')
    const $html = cheerio.load(html)
    const style = $html('noscript > img')[0].attribs.style

    expect(style).not.toContain(`background-position`)
    expect(style).not.toContain(`background-size`)
    expect(style).not.toContain(
      `background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='400' height='400' viewBox='0 0 400 400'%3E%3Cfilter id='blur' filterUnits='userSpaceOnUse' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20' edgeMode='duplicate' /%3E%3CfeComponentTransfer%3E%3CfeFuncA type='discrete' tableValues='1 1' /%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Cimage filter='url(%23blur)' href='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMDAwMDAwQEBAQFBQUFBQcHBgYHBwsICQgJCAsRCwwLCwwLEQ8SDw4PEg8bFRMTFRsfGhkaHyYiIiYwLTA+PlT/wAALCAAKAAoBAREA/8QAMwABAQEAAAAAAAAAAAAAAAAAAAcJEAABAwUAAwAAAAAAAAAAAAAFAAYRAQMEEyEVMlH/2gAIAQEAAD8Az1bLPaxhiuk0QdeCOLDtHixN2dmd2bsc5FPX7VTREX//2Q==' x='0' y='0' height='100%25' width='100%25'/%3E%3C/svg%3E")`
    )
  })

  it('should remove blurry placeholder after image loads', async () => {
    const browser = await next.browser('/blurry-placeholder')
    await retry(async () => {
      const bg = await getComputedStyle(
        browser,
        'blurry-placeholder',
        'background-image'
      )
      expect(bg).toBe('none')
    })

    expect(
      await getComputedStyle(
        browser,
        'blurry-placeholder-with-lazy',
        'background-image'
      )
    ).toBe(
      `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='400' height='400' viewBox='0 0 400 400'%3E%3Cfilter id='blur' filterUnits='userSpaceOnUse' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20' edgeMode='duplicate' /%3E%3CfeComponentTransfer%3E%3CfeFuncA type='discrete' tableValues='1 1' /%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Cimage filter='url(%23blur)' href='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMDAwMDAwQEBAQFBQUFBQcHBgYHBwsICQgJCAsRCwwLCwwLEQ8SDw4PEg8bFRMTFRsfGhkaHyYiIiYwLTA+PlT/wAALCAAKAAoBAREA/8QAMwABAQEAAAAAAAAAAAAAAAAAAAcJEAABAwUAAwAAAAAAAAAAAAAFAAYRAQMEEyEVMlH/2gAIAQEAAD8Az1bLPaxhiuk0QdeCOLDtHixN2dmd2bsc5FPX7VTREX//2Q==' x='0' y='0' height='100%25' width='100%25'/%3E%3C/svg%3E")`
    )

    await browser.eval('document.getElementById("spacer").remove()')

    await retry(async () => {
      const bg = await getComputedStyle(
        browser,
        'blurry-placeholder-with-lazy',
        'background-image'
      )
      expect(bg).toBe('none')
    })
  })

  it('should be valid HTML', async () => {
    const browser = await next.browser('/valid-html-w3c')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await browser.hasElementByCssSelector('img')).toBeTruthy()
    const url = await browser.url()
    const result = (await validateHTML({
      url,
      format: 'json',
      isLocal: true,
      validator: 'whatwg',
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
    })) as any
    expect(result.isValid).toBe(true)
    expect(result.errors).toEqual([])
  })
})
