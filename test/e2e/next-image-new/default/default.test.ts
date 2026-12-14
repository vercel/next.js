import cheerio from 'cheerio'
import { retry, getDeploymentId } from 'next-test-utils'
import { nextTestSetup, isNextDev } from 'e2e-utils'

// Deploy mode exclusion: This suite reads local build artifacts that deployments do not expose.
// Image URL assertions assume local-relative `/_next/image?url=...`
// paths and access to `.next/static` on disk; deploy mode rewrites URLs
// through the Vercel hostname and has no on-disk `.next/`.
// @force-gate !deploy
describe('Image Component Default Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  let dpl: string
  let assetDpl: string
  beforeAll(() => {
    dpl = getDeploymentId(next.testDir, isNextDev).getDeploymentIdQuery(true)
    assetDpl = getDeploymentId(next.testDir, isNextDev).getAssetQuery(true)
  })

  // Reads the `next/head` image preload links from the server-rendered HTML.
  // next/head removes them from the DOM once the image has loaded.
  async function getImagePreloads(path: string) {
    const $ = cheerio.load(await next.render(path))
    return $('head link[rel=preload][as=image]')
      .toArray()
      .map((link) => {
        const attr = (name: string) => $(link).attr(name) ?? ''
        return {
          fetchpriority: attr('fetchpriority'),
          imagesrcset: attr('imagesrcset'),
          imagesizes: attr('imagesizes'),
          crossorigin: attr('crossorigin'),
          referrerpolicy: attr('referrerpolicy'),
        }
      })
  }

  async function getImageUrls(browser) {
    return await Promise.all(
      (await browser.elementsByCss('img')).map(async (link) =>
        new URL(await link.getAttribute('src'), next.url).toString()
      )
    )
  }

  it('should load the images', async () => {
    const browser = await next.browser('/')

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).not.toBe(0)
    })

    expect(await getImageUrls(browser)).toContain(
      `${next.url}/_next/image?url=%2Ftest.jpg&w=828&q=75${dpl}`
    )
  })

  it('should preload priority images', async () => {
    const browser = await next.browser('/priority')

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).not.toBe(0)
    })

    const entries = await getImagePreloads('/priority')

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.webp&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.webp&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.webp&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.webp&w=828&q=75${dpl} 2x`,
      crossorigin: 'use-credentials',
      referrerpolicy: '',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '100vw',
      imagesrcset: `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`,
      crossorigin: '',
      referrerpolicy: '',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.png&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.png&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.png&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.png&w=828&q=75${dpl} 2x`,
      crossorigin: '',
      referrerpolicy: 'no-referrer',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.tiff&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.tiff&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.tiff&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.tiff&w=828&q=75${dpl} 2x`,
      crossorigin: '',
      referrerpolicy: '',
    })

    // When priority={true}, we should _not_ set loading="lazy"
    expect(
      await browser.elementById('basic-image').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('load-eager').getAttribute('loading')
    ).toBe('eager')
    expect(
      await browser.elementById('responsive1').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('responsive2').getAttribute('loading')
    ).toBe(null)

    // When priority={true}, we not should set fetchpriority="high"
    expect(
      await browser.elementById('basic-image').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('load-eager').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('responsive1').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('responsive2').getAttribute('fetchpriority')
    ).toBe(null)

    // Setting fetchPriority="low" directly should pass-through to <img>
    expect(
      await browser.elementById('pri-low').getAttribute('fetchpriority')
    ).toBe('low')
    expect(await browser.elementById('pri-low').getAttribute('loading')).toBe(
      'lazy'
    )

    expect(
      await browser.elementById('belowthefold').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('belowthefold').getAttribute('loading')
    ).toBe(null)

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    expect(warnings).not.toMatch(
      /was detected as the Largest Contentful Paint/gm
    )
    expect(warnings).not.toMatch(/React does not recognize the (.+) prop/gm)
  })

  it('should work with preload prop', async () => {
    const browser = await next.browser('/preload')

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).not.toBe(0)
    })

    const entries = await getImagePreloads('/preload')

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.webp&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.webp&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.webp&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.webp&w=828&q=75${dpl} 2x`,
      crossorigin: 'use-credentials',
      referrerpolicy: '',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '100vw',
      imagesrcset: `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`,
      crossorigin: '',
      referrerpolicy: '',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.png&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.png&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.png&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.png&w=828&q=75${dpl} 2x`,
      crossorigin: '',
      referrerpolicy: 'no-referrer',
    })

    expect(
      entries.find(
        (item) =>
          item.imagesrcset ===
          `/_next/image?url=%2Ftest.tiff&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.tiff&w=828&q=75${dpl} 2x`
      )
    ).toEqual({
      fetchpriority: '',
      imagesizes: '',
      imagesrcset: `/_next/image?url=%2Ftest.tiff&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.tiff&w=828&q=75${dpl} 2x`,
      crossorigin: '',
      referrerpolicy: '',
    })

    // When preload={true}, we should _not_ set loading="lazy"
    expect(
      await browser.elementById('basic-image').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('load-eager').getAttribute('loading')
    ).toBe('eager')
    expect(
      await browser.elementById('responsive1').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('responsive2').getAttribute('loading')
    ).toBe(null)

    // When preload={true}, we not should set fetchpriority="high"
    expect(
      await browser.elementById('basic-image').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('load-eager').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('responsive1').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('responsive2').getAttribute('fetchpriority')
    ).toBe(null)

    // Setting fetchPriority="low" directly should pass-through to <img>
    expect(
      await browser.elementById('pri-low').getAttribute('fetchpriority')
    ).toBe('low')
    expect(await browser.elementById('pri-low').getAttribute('loading')).toBe(
      'lazy'
    )

    expect(
      await browser.elementById('belowthefold').getAttribute('fetchpriority')
    ).toBe(null)
    expect(
      await browser.elementById('belowthefold').getAttribute('loading')
    ).toBe(null)

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    expect(warnings).not.toMatch(
      /was detected as the Largest Contentful Paint/gm
    )
    expect(warnings).not.toMatch(/React does not recognize the (.+) prop/gm)
  })

  it('should not pass through user-provided srcset (causing a flash)', async () => {
    const html = await next.render('/drop-srcset')
    const $html = cheerio.load(html)

    const els = [].slice.apply($html('img'))
    expect(els.length).toBe(1)

    const [el] = els

    expect(el.attribs.src).not.toBe('/truck.jpg')
    expect(el.attribs.srcset).not.toBe(
      '/truck375.jpg 375w, /truck640.jpg 640w, /truck.jpg'
    )
    expect(el.attribs.srcSet).not.toBe(
      '/truck375.jpg 375w, /truck640.jpg 640w, /truck.jpg'
    )
  })

  it('should update the image on src change', async () => {
    const browser = await next.browser('/update')

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("update-image").src`)
      ).toMatch(/test\.jpg/)
    })

    await browser.eval(`document.getElementById("toggle").click()`)

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("update-image").src`)
      ).toMatch(/test\.png/)
    })
  })

  it('should callback onLoadingComplete when image is fully loaded', async () => {
    const browser = await next.browser('/on-loading-complete')

    await browser.eval(
      `document.getElementById("footer").scrollIntoView({behavior: "smooth"})`
    )

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img1").currentSrc`)
      ).toMatch(/test(.*)jpg/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img2").currentSrc`)
      ).toMatch(/test(.*).png/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img3").currentSrc`)
      ).toMatch(/test\.svg/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img4").currentSrc`)
      ).toMatch(/test(.*)ico/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg1").textContent`)
      ).toBe('loaded 1 img1 with dimensions 128x128')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg2").textContent`)
      ).toBe('loaded 1 img2 with dimensions 400x400')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg3").textContent`)
      ).toBe('loaded 1 img3 with dimensions 400x400')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg4").textContent`)
      ).toBe('loaded 1 img4 with dimensions 32x32')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg5").textContent`)
      ).toBe('loaded 1 img5 with dimensions 3x5')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg6").textContent`)
      ).toBe('loaded 1 img6 with dimensions 3x5')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg7").textContent`)
      ).toBe('loaded 1 img7 with dimensions 400x400')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg8").textContent`)
      ).toBe('loaded 1 img8 with dimensions 640x373')
    })
    await retry(async () => {
      expect(
        await browser.eval(
          `document.getElementById("img8").getAttribute("data-nimg")`
        )
      ).toBe('1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img8").currentSrc`)
      ).toMatch(/wide.png/)
    })
    await browser.eval('document.getElementById("toggle").click()')
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg8").textContent`)
      ).toBe('loaded 2 img8 with dimensions 400x300')
    })
    await retry(async () => {
      expect(
        await browser.eval(
          `document.getElementById("img8").getAttribute("data-nimg")`
        )
      ).toBe('1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img8").currentSrc`)
      ).toMatch(/test-rect.jpg/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg9").textContent`)
      ).toBe('loaded 1 img9 with dimensions 400x400')
    })

    if (isNextDev) {
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      expect(warnings).toMatch(
        /Image with src "(.*)" is using deprecated "onLoadingComplete" property/gm
      )
    }
  })

  it('should callback native onLoad with sythetic event', async () => {
    const browser = await next.browser('/on-load')

    await browser.eval(
      `document.getElementById("msg1").scrollIntoView({behavior: "smooth"})`
    )

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg1").textContent`)
      ).toBe('loaded img1 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg2").textContent`)
      ).toBe('loaded img2 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg3").textContent`)
      ).toBe('loaded img3 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg4").textContent`)
      ).toBe('loaded img4 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg5").textContent`)
      ).toBe('loaded img5 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg6").textContent`)
      ).toBe('loaded img6 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(
          `document.getElementById("img5").getAttribute("data-nimg")`
        )
      ).toBe('1')
    })

    await browser.eval('document.getElementById("toggle").click()')

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg1").textContent`)
      ).toBe('loaded img1 with native onLoad, count 2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg2").textContent`)
      ).toBe('loaded img2 with native onLoad, count 2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg3").textContent`)
      ).toBe('loaded img3 with native onLoad, count 2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg4").textContent`)
      ).toBe('loaded img4 with native onLoad, count 2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg5").textContent`)
      ).toBe('loaded img5 with native onLoad, count 1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg6").textContent`)
      ).toBe('loaded img6 with native onLoad, count 1')
    })

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img1").currentSrc`)
      ).toMatch(/test(.*)jpg/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img2").currentSrc`)
      ).toMatch(/test(.*).png/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img3").currentSrc`)
      ).toMatch(/test\.svg/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img4").currentSrc`)
      ).toMatch(/test(.*)ico/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img5").currentSrc`)
      ).toMatch(/wide.png/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img6").currentSrc`)
      ).toBe(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mO8ysv7HwAEngHwC+JqOgAAAABJRU5ErkJggg=='
      )
    })
  })

  it('should callback native onError when error occurred while loading image', async () => {
    const browser = await next.browser('/on-error')
    await browser.eval(
      `document.getElementById("img1").scrollIntoView({behavior: "smooth"})`
    )
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg1").textContent`)
      ).toBe('no error occurred for img1')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img1").style.color`)
      ).toBe('transparent')
    })
    await browser.eval(
      `document.getElementById("img2").scrollIntoView({behavior: "smooth"})`
    )
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg2").textContent`)
      ).toBe('no error occurred for img2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img2").style.color`)
      ).toBe('transparent')
    })
    await browser.eval(`document.getElementById("toggle").click()`)
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg2").textContent`)
      ).toBe('error occurred while loading img2')
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("img2").style.color`)
      ).toBe('')
    })
  })

  it('should callback native onError even when error before hydration', async () => {
    const browser = await next.browser('/on-error-before-hydration')
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("msg").textContent`)
      ).toBe('error state')
    })
  })

  it('should work with image with blob src', async () => {
    const browser = await next.browser('/blob')

    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("blob-image").src`)
      ).toMatch(/^blob:/)
    })
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("blob-image").srcset`)
      ).toBe('')
    })
  })

  it('should lazy load with placeholder=blur', async () => {
    const browser = await next.browser('/placeholder-blur')

    // blur1
    expect(
      normalizeURL(await browser.elementById('blur1').getAttribute('src'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=828&q=75${assetDpl}`
    )
    expect(
      normalizeURL(await browser.elementById('blur1').getAttribute('srcset'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=640&q=75${assetDpl} 1x, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=828&q=75${assetDpl} 2x`
    )
    expect(await browser.elementById('blur1').getAttribute('loading')).toBe(
      'lazy'
    )
    expect(await browser.elementById('blur1').getAttribute('sizes')).toBeNull()
    expect(await browser.elementById('blur1').getAttribute('style')).toContain(
      'color:transparent;background-size:cover;background-position:50% 50%;background-repeat:no-repeat;'
    )
    expect(await browser.elementById('blur1').getAttribute('height')).toBe(
      '400'
    )
    expect(await browser.elementById('blur1').getAttribute('width')).toBe('400')
    await browser.eval(
      `document.getElementById("blur1").scrollIntoView({behavior: "smooth"})`
    )
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("blur1").currentSrc`)
      ).toMatch(/test(.*)jpg/)
    })
    expect(
      normalizeURL(await browser.elementById('blur1').getAttribute('src'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=828&q=75${assetDpl}`
    )
    expect(
      normalizeURL(await browser.elementById('blur1').getAttribute('srcset'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=640&q=75${assetDpl} 1x, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.jpg&w=828&q=75${assetDpl} 2x`
    )
    expect(await browser.elementById('blur1').getAttribute('loading')).toBe(
      'lazy'
    )
    expect(await browser.elementById('blur1').getAttribute('sizes')).toBeNull()
    expect(await browser.elementById('blur1').getAttribute('style')).toBe(
      'color: transparent;'
    )
    expect(await browser.elementById('blur1').getAttribute('height')).toBe(
      '400'
    )
    expect(await browser.elementById('blur1').getAttribute('width')).toBe('400')

    // blur2
    expect(
      normalizeURL(await browser.elementById('blur2').getAttribute('src'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=3840&q=75${assetDpl}`
    )
    expect(
      normalizeURL(await browser.elementById('blur2').getAttribute('srcset'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=384&q=75${assetDpl} 384w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=640&q=75${assetDpl} 640w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=750&q=75${assetDpl} 750w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=828&q=75${assetDpl} 828w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1080&q=75${assetDpl} 1080w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1200&q=75${assetDpl} 1200w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1920&q=75${assetDpl} 1920w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=2048&q=75${assetDpl} 2048w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=3840&q=75${assetDpl} 3840w`
    )
    expect(await browser.elementById('blur2').getAttribute('sizes')).toBe(
      '50vw'
    )
    expect(await browser.elementById('blur2').getAttribute('loading')).toBe(
      'lazy'
    )
    expect(await browser.elementById('blur2').getAttribute('style')).toContain(
      'color:transparent;background-size:cover;background-position:50% 50%;background-repeat:no-repeat'
    )
    expect(await browser.elementById('blur2').getAttribute('height')).toBe(
      '400'
    )
    expect(await browser.elementById('blur2').getAttribute('width')).toBe('400')
    await browser.eval(
      `document.getElementById("blur2").scrollIntoView({behavior: "smooth"})`
    )
    await retry(async () => {
      expect(
        await browser.eval(`document.getElementById("blur2").currentSrc`)
      ).toMatch(/test(.*)png/)
    })
    expect(
      normalizeURL(await browser.elementById('blur2').getAttribute('src'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=3840&q=75${assetDpl}`
    )
    expect(
      normalizeURL(await browser.elementById('blur2').getAttribute('srcset'))
    ).toBe(
      `/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=384&q=75${assetDpl} 384w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=640&q=75${assetDpl} 640w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=750&q=75${assetDpl} 750w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=828&q=75${assetDpl} 828w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1080&q=75${assetDpl} 1080w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1200&q=75${assetDpl} 1200w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=1920&q=75${assetDpl} 1920w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=2048&q=75${assetDpl} 2048w, /_next/image?url=%2F_next%2Fstatic%2Fmedia%2Ftest.HASH.png&w=3840&q=75${assetDpl} 3840w`
    )
    expect(await browser.elementById('blur2').getAttribute('sizes')).toBe(
      '50vw'
    )
    expect(await browser.elementById('blur2').getAttribute('loading')).toBe(
      'lazy'
    )
    expect(await browser.elementById('blur2').getAttribute('style')).toBe(
      'color: transparent;'
    )
    expect(await browser.elementById('blur2').getAttribute('height')).toBe(
      '400'
    )
    expect(await browser.elementById('blur2').getAttribute('width')).toBe('400')
  })
})

function normalizeURL(text: string) {
  return text
    .replace(/test\.[0-9a-z_-]{4,}\.(png|jpe?g)/g, 'test.HASH.$1')
    .replace(/_next%2Fstatic%2Fimmutable%2F/g, '_next%2Fstatic%2F')
}
