import cheerio from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('Image Component Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  let dpl: string
  beforeAll(() => {
    dpl = next.getDeploymentIdQuery(true)
  })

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
      expect(result).toBeGreaterThan(0)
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
      expect(result).toBeGreaterThan(0)
    })

    const links = await browser.elementsByCss('link[rel=preload][as=image]')
    const entries = []
    for (const link of links) {
      const imagesrcset = await link.getAttribute('imagesrcset')
      const imagesizes = await link.getAttribute('imagesizes')
      entries.push({ imagesrcset, imagesizes })
    }

    expect(entries).toEqual([
      {
        imagesizes: '',
        imagesrcset: `/_next/image?url=%2Ftest.jpg&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.jpg&w=828&q=75${dpl} 2x`,
      },
      {
        imagesizes: '',
        imagesrcset: `/_next/image?url=%2Ftest.gif&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.gif&w=828&q=75${dpl} 2x`,
      },
      {
        imagesizes: '',
        imagesrcset: `/_next/image?url=%2Ftest.png&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.png&w=828&q=75${dpl} 2x`,
      },
      {
        imagesizes: '100vw',
        imagesrcset: `/_next/image?url=%2Fwide.png&w=640&q=75${dpl} 640w, /_next/image?url=%2Fwide.png&w=750&q=75${dpl} 750w, /_next/image?url=%2Fwide.png&w=828&q=75${dpl} 828w, /_next/image?url=%2Fwide.png&w=1080&q=75${dpl} 1080w, /_next/image?url=%2Fwide.png&w=1200&q=75${dpl} 1200w, /_next/image?url=%2Fwide.png&w=1920&q=75${dpl} 1920w, /_next/image?url=%2Fwide.png&w=2048&q=75${dpl} 2048w, /_next/image?url=%2Fwide.png&w=3840&q=75${dpl} 3840w`,
      },
      {
        imagesizes: '',
        imagesrcset: `/_next/image?url=%2Ftest.tiff&w=640&q=75${dpl} 1x, /_next/image?url=%2Ftest.tiff&w=828&q=75${dpl} 2x`,
      },
    ])

    expect(
      await browser.elementById('basic-image').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser
        .elementById('basic-image-with-crossorigin')
        .getAttribute('loading')
    ).toBe(null)
    expect(
      await browser
        .elementById('basic-image-with-referrerpolicy')
        .getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('load-eager').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('responsive1').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('responsive2').getAttribute('loading')
    ).toBe(null)
    expect(
      await browser.elementById('belowthefold').getAttribute('loading')
    ).toBe(null)

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    expect(warnings).not.toMatch(
      /was detected as the Largest Contentful Paint/gm
    )

    expect(
      await browser.elementsByCss(
        'link[rel=preload][as=image][crossorigin=use-credentials][imagesrcset*="test.gif"]'
      )
    ).toHaveLength(1)

    expect(
      await browser.elementsByCss(
        'link[rel=preload][as=image][referrerpolicy="no-referrer"][imagesrcset*="test.png"]'
      )
    ).toHaveLength(1)
  })

  it('should not pass through user-provided srcset (causing a flash)', async () => {
    const html = await next.render('/drop-srcset')
    const $html = cheerio.load(html)

    const els = [].slice.apply($html('img'))
    expect(els.length).toBe(2)

    const [el, noscriptEl] = els
    expect(noscriptEl.attribs.src).toBeDefined()
    expect(noscriptEl.attribs.srcset).toBeDefined()

    expect(el.attribs.src).toBeDefined()
    expect(el.attribs.srcset).toBeUndefined()
    expect(el.attribs.srcSet).toBeUndefined()
  })

  it('should update the image on src change', async () => {
    const browser = await next.browser('/update')

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("update-image").src`
      )
      expect(src).toMatch(/test\.jpg/)
    })

    await browser.eval(`document.getElementById("toggle").click()`)

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("update-image").src`
      )
      expect(src).toMatch(/test\.png/)
    })
  })

  it('should callback onLoadingComplete when image is fully loaded', async () => {
    const browser = await next.browser('/on-loading-complete')

    await browser.eval(
      `document.getElementById("footer").scrollIntoView({behavior: "smooth"})`
    )

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img1").currentSrc`
      )
      expect(src).toMatch(/test(.*)jpg/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img2").currentSrc`
      )
      expect(src).toMatch(/test(.*).png/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img3").currentSrc`
      )
      expect(src).toMatch(/test\.svg/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img4").currentSrc`
      )
      expect(src).toMatch(/test(.*)ico/)
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg1").textContent`
      )
      expect(text).toBe('loaded 1 img1 with dimensions 128x128')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg2").textContent`
      )
      expect(text).toBe('loaded 1 img2 with dimensions 400x400')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg3").textContent`
      )
      expect(text).toBe('loaded 1 img3 with dimensions 266x266')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg4").textContent`
      )
      expect(text).toBe('loaded 1 img4 with dimensions 21x21')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg5").textContent`
      )
      expect(text).toBe('loaded 1 img5 with dimensions 3x5')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg6").textContent`
      )
      expect(text).toBe('loaded 1 img6 with dimensions 3x5')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg7").textContent`
      )
      expect(text).toBe('loaded 1 img7 with dimensions 400x400')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg8").textContent`
      )
      expect(text).toBe('loaded 1 img8 with dimensions 640x373')
    })
    await retry(async () => {
      const attr = await browser.eval(
        `document.getElementById("img8").getAttribute("data-nimg")`
      )
      expect(attr).toBe('intrinsic')
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img8").currentSrc`
      )
      expect(src).toMatch(/wide.png/)
    })
    await browser.eval('document.getElementById("toggle").click()')
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg8").textContent`
      )
      expect(text).toBe('loaded 2 img8 with dimensions 400x300')
    })
    await retry(async () => {
      const attr = await browser.eval(
        `document.getElementById("img8").getAttribute("data-nimg")`
      )
      expect(attr).toBe('fixed')
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img8").currentSrc`
      )
      expect(src).toMatch(/test-rect.jpg/)
    })
  })

  it('should callback native onLoad in most cases', async () => {
    const browser = await next.browser('/on-load')

    await browser.eval(
      `document.getElementById("footer").scrollIntoView({behavior: "smooth"})`
    )

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img1").currentSrc`
      )
      expect(src).toMatch(/test(.*)jpg/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img2").currentSrc`
      )
      expect(src).toMatch(/test(.*).png/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img3").currentSrc`
      )
      expect(src).toMatch(/test\.svg/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img4").currentSrc`
      )
      expect(src).toMatch(/test(.*)ico/)
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg1").textContent`
      )
      expect(text).toBe('loaded 1 img1 with native onLoad')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg2").textContent`
      )
      expect(text).toBe('loaded 1 img2 with native onLoad')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg3").textContent`
      )
      expect(text).toBe('loaded 1 img3 with native onLoad')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg4").textContent`
      )
      expect(text).toBe('loaded 1 img4 with native onLoad')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg8").textContent`
      )
      expect(text).toBe('loaded 1 img8 with native onLoad')
    })
    await retry(async () => {
      const attr = await browser.eval(
        `document.getElementById("img8").getAttribute("data-nimg")`
      )
      expect(attr).toBe('intrinsic')
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img8").currentSrc`
      )
      expect(src).toMatch(/wide.png/)
    })
    await browser.eval('document.getElementById("toggle").click()')
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg8").textContent`
      )
      expect(text).toBe('loaded 3 img8 with native onLoad')
    })
    await retry(async () => {
      const attr = await browser.eval(
        `document.getElementById("img8").getAttribute("data-nimg")`
      )
      expect(attr).toBe('fixed')
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img8").currentSrc`
      )
      expect(src).toMatch(/test-rect.jpg/)
    })
  })

  it('should callback native onError when error occurred while loading image', async () => {
    const browser = await next.browser('/on-error')

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img1").currentSrc`
      )
      expect(src).toMatch(/test\.png/)
    })
    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("img2").currentSrc`
      )
      expect(src).toMatch(/nonexistent-img\.png/)
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg1").textContent`
      )
      expect(text).toBe('no error occurred')
    })
    await retry(async () => {
      const text = await browser.eval(
        `document.getElementById("msg2").textContent`
      )
      expect(text).toBe('error occurred while loading img2')
    })
  })

  it('should work with image with blob src', async () => {
    const browser = await next.browser('/blob')

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("blob-image").src`
      )
      expect(src).toMatch(/^blob:/)
    })
    await retry(async () => {
      const srcset = await browser.eval(
        `document.getElementById("blob-image").srcset`
      )
      expect(srcset).toBe('')
    })
  })

  it('should re-lazyload images after src changes', async () => {
    const browser = await next.browser('/lazy-src-change')
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).toBeLessThan(400)
    })

    await browser.eval(
      'document.getElementById("spacer").style.display = "none"'
    )

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).toBeGreaterThanOrEqual(400)
    })

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("basic-image").currentSrc`
      )
      expect(src).toMatch(/test\.jpg/)
    })

    await browser.eval(
      'document.getElementById("spacer").style.display = "block"'
    )
    await browser.eval(
      'document.getElementById("button-change-image-src").click()'
    )
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).toBeLessThan(400)
    })

    await browser.eval(
      'document.getElementById("spacer").style.display = "none"'
    )
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('basic-image').naturalWidth`
      )
      expect(result).toBeGreaterThanOrEqual(400)
    })

    await retry(async () => {
      const src = await browser.eval(
        `document.getElementById("basic-image").currentSrc`
      )
      expect(src).toMatch(/test\.png/)
    })
  })

  it('should initially load only two of four images using lazyroot', async () => {
    const browser = await next.browser('/lazy-withref')
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('myImage1').naturalWidth`
      )
      expect(result).toBeLessThan(400)
    })

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('myImage4').naturalWidth`
      )
      expect(result).toBeLessThan(400)
    })

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('myImage2').naturalWidth`
      )
      expect(result).toBeGreaterThanOrEqual(400)
    })

    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('myImage3').naturalWidth`
      )
      expect(result).toBeGreaterThanOrEqual(400)
    })

    const imageUrls = await getImageUrls(browser)
    expect(imageUrls).not.toContain(
      `${next.url}/_next/image?url=%2Ftest.jpg&w=828&q=75${dpl}`
    )
    expect(imageUrls).toContain(
      `${next.url}/_next/image?url=%2Ftest.png&w=828&q=75${dpl}`
    )
    expect(imageUrls).toContain(`${next.url}/test.svg`)
    expect(imageUrls).not.toContain(
      `${next.url}/_next/image?url=%2Ftest.webp&w=828&q=75${dpl}`
    )
  })
})
