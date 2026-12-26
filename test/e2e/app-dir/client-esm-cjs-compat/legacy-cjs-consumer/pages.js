const React = require('react')
const Link = require('next/link')
const Router = require('next/router')
const { useRouter, withRouter } = require('next/router')
const withRouterDeep = require('next/dist/client/with-router')
const { useRouter: useCompatRouter } = require('next/compat/router')
const ImageMod = require('next/image')
const Image = ImageMod.default || ImageMod
const Head = require('next/head')
const Script = require('next/script')
const dynamic = require('next/dynamic')

// Must NOT throw on initial module evaluation before Pages Router hydration!
const eventsAvailableAtLoad = Boolean(
  Router && Router.events && typeof Router.events.on === 'function'
)

const DynamicBox = dynamic(
  function () {
    return Promise.resolve(function Box() {
      return React.createElement(
        'span',
        { id: 'cjs-pages-dynamic' },
        'pages-dynamic-ok'
      )
    })
  },
  { ssr: false }
)

const WithRouterBadge = withRouter(function Badge(props) {
  return React.createElement(
    'span',
    { id: 'cjs-pages-with-router' },
    props.router ? props.router.pathname : 'missing'
  )
})

function PagesCjsConsumer(props) {
  const router = useRouter()
  const compatRouter = useCompatRouter()
  const [eventsLog, setEventsLog] = React.useState([])
  const [singletonOk, setSingletonOk] = React.useState('pending')

  React.useEffect(
    function () {
      setSingletonOk(
        String(props.esmRouter === Router && Router === Router.default)
      )
      function onStart(url) {
        if (typeof window !== 'undefined') {
          window.__pagesRouteEvents = (window.__pagesRouteEvents || []).concat(
            url
          )
        }
        setEventsLog(function (prev) {
          return prev.concat('start:' + url)
        })
      }
      Router.events.on('routeChangeStart', onStart)
      return function () {
        Router.events.off('routeChangeStart', onStart)
      }
    },
    [props.esmRouter]
  )

  return React.createElement(
    'div',
    { id: 'cjs-pages-root' },
    React.createElement(
      Head,
      null,
      React.createElement('meta', { name: 'cjs-head', content: 'ok' })
    ),
    React.createElement(
      Link,
      { href: '/pages-about', id: 'cjs-pages-link' },
      'Pages Link About'
    ),
    React.createElement(
      'button',
      {
        id: 'cjs-pages-push-btn',
        onClick: function () {
          Router.push('/pages-about')
        },
      },
      'Push Pages About'
    ),
    React.createElement(Image, {
      id: 'cjs-pages-image',
      src: '/pixel.png',
      alt: 'pixel',
      width: 1,
      height: 1,
      unoptimized: true,
    }),
    React.createElement(Script, { id: 'cjs-pages-script' }, ''),
    React.createElement(DynamicBox),
    React.createElement(WithRouterBadge),
    React.createElement(
      'span',
      { id: 'cjs-pages-use-router' },
      router.pathname
    ),
    React.createElement(
      'span',
      { id: 'cjs-pages-compat' },
      compatRouter ? compatRouter.pathname : 'null'
    ),
    React.createElement('span', { id: 'cjs-pages-singleton' }, singletonOk),
    React.createElement(
      'span',
      { id: 'cjs-pages-events-load' },
      String(eventsAvailableAtLoad)
    ),
    React.createElement(
      'span',
      { id: 'cjs-pages-with-router-deep' },
      String(typeof (withRouterDeep.default || withRouterDeep) === 'function')
    ),
    React.createElement(
      'span',
      { id: 'cjs-pages-with-router-deep-direct' },
      String(typeof withRouterDeep === 'function')
    ),
    React.createElement('span', { id: 'cjs-pages-events' }, eventsLog.join(','))
  )
}

module.exports = { PagesCjsConsumer, Router }
