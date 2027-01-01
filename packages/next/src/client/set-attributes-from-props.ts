const DOMAttributeNames: Record<string, string> = {
  acceptCharset: 'accept-charset',
  className: 'class',
  htmlFor: 'for',
  httpEquiv: 'http-equiv',
  noModule: 'noModule',
}

const ignoreProps = new Set([
  'onLoad',
  'onReady',
  'dangerouslySetInnerHTML',
  'children',
  'onError',
  'strategy',
  'stylesheets',
])

export function setAttributesFromProps(el: HTMLElement, props: object) {
  const isScript = el.tagName === 'SCRIPT'
  for (const [p, value] of Object.entries(props)) {
    // we don't render undefined props to the DOM
    if (value === undefined || ignoreProps.has(p)) continue

    const attr = DOMAttributeNames[p] || p.toLowerCase()
    const isBoolScript =
      isScript && (attr === 'async' || attr === 'defer' || attr === 'noModule')

    if (isBoolScript) {
      // Correctly assign boolean script attributes
      // https://github.com/vercel/next.js/pull/20748
      ;(el as HTMLScriptElement)[attr] = !!value
    } else {
      el.setAttribute(attr, String(value))
    }

    // Remove falsy non-zero boolean attributes so they are correctly interpreted
    // (e.g. if we set them to false, this coerces to the string "false", which the browser interprets as true)
    if (value === false || (isBoolScript && (!value || value === 'false'))) {
      // Call setAttribute before, as we need to set and unset the attribute to override force async:
      // https://html.spec.whatwg.org/multipage/scripting.html#script-force-async
      el.setAttribute(attr, '')
      el.removeAttribute(attr)
    }
  }
}
