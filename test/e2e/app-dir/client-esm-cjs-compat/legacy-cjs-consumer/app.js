'use client'

const React = require('react')
const Link = require('next/link')
const { useLinkStatus } = require('next/link')
const ImageMod = require('next/image')
const Image = ImageMod.default || ImageMod
const Head = require('next/head')
const ScriptMod = require('next/script')
const Script = ScriptMod.default || ScriptMod
const dynamicMod = require('next/dynamic')
const dynamic = dynamicMod.default || dynamicMod
const PagesErrorMod = require('next/dist/pages/_error')
const ErrorMod = require('next/error')
const { useRouter: useCompatRouter } = require('next/compat/router')

const DynamicBox = dynamic(function () {
  return Promise.resolve(function Box() {
    return React.createElement('span', { id: 'cjs-app-dynamic' }, 'dynamic-ok')
  })
})

function LinkStatusLabel() {
  const status = useLinkStatus()
  return React.createElement(
    'span',
    { id: 'cjs-app-link-status' },
    status.pending ? 'pending' : 'idle'
  )
}

function AppCjsConsumer() {
  const compatRouter = useCompatRouter()
  // Rendered on both SSR and client to verify `typeof process.emit` is not falsified
  // in user/third-party code (no hydration mismatch and guarded check succeeds).
  const guardedProcessEmitType =
    typeof process !== 'undefined' && typeof process.emit === 'function'
      ? 'function'
      : typeof process.emit
  const [processEmitOk, setProcessEmitOk] = React.useState(false)
  React.useEffect(function () {
    if (typeof process.emit === 'function') {
      process.emit('client-esm-cjs-compat-test')
      setProcessEmitOk(true)
    }
  }, [])
  return React.createElement(
    'div',
    { id: 'cjs-app-root' },
    React.createElement(
      Head,
      null,
      React.createElement('title', null, 'noop-head-app')
    ),
    React.createElement(
      Link,
      { href: '/about', id: 'cjs-app-link' },
      'Go About ',
      React.createElement(LinkStatusLabel)
    ),
    React.createElement(Image, {
      id: 'cjs-app-image',
      src: '/pixel.png',
      alt: 'pixel',
      width: 1,
      height: 1,
      unoptimized: true,
    }),
    React.createElement(
      Script,
      { id: 'cjs-app-script' },
      'window.__cjsAppScript = true;'
    ),
    React.createElement(DynamicBox),
    React.createElement(
      'span',
      { id: 'cjs-app-compat' },
      compatRouter === null ? 'null' : 'non-null'
    ),
    React.createElement(
      'span',
      { id: 'cjs-app-process-emit-guarded' },
      guardedProcessEmitType
    ),
    React.createElement(
      'span',
      { id: 'cjs-app-process-emit' },
      String(processEmitOk)
    ),
    React.createElement(
      'span',
      { id: 'cjs-app-types' },
      JSON.stringify({
        linkIsFn: typeof Link === 'function',
        linkIsOwnDefault: Link === Link.default,
        useLinkStatusIsFn: typeof useLinkStatus === 'function',
        headIsFn: typeof Head === 'function',
        scriptIsFn: typeof Script === 'function',
        scriptModIsFn: typeof ScriptMod === 'function',
        dynamicIsFn: typeof dynamic === 'function',
        dynamicModIsFn: typeof dynamicMod === 'function',
        errorDefaultSame:
          (ErrorMod.default || ErrorMod) ===
          (PagesErrorMod.default || PagesErrorMod),
        errorCatchErrorIsFn: typeof ErrorMod.catchError === 'function',
      })
    )
  )
}

module.exports = { AppCjsConsumer }
