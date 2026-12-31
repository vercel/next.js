/**
 * Before starting the Next.js runtime and requiring any module, we need to make
 * sure the following scripts are executed in the correct order:
 * - Polyfills
 * - next/script with `beforeInteractive` strategy
 */

if (process.env.__NEXT_DEV_SERVER) {
  // Capture the asset prefix for the dev server's WebSocket while
  // `document.currentScript` still is the entry script.
  require('./dev/hot-reloader/app/asset-prefix') as typeof import('./dev/hot-reloader/app/asset-prefix')
} else {
  // Only the dev server needs the asset prefix. In production,
  // `document.currentScript` isn't reliable: the Turbopack shared runtime can
  // run this module from the inline chunk-group bootstrap script, e.g. when a
  // resumed response emits that bootstrap after the runtime has loaded.
}

window.next = {
  version: process.env.__NEXT_VERSION,
  appDir: true,
}

async function loadScriptsInSequence(
  scripts: [src: string, props: { [prop: string]: any }][],
  hydrate: () => void
) {
  if (scripts?.length) {
    try {
      const { setAttributesFromProps } =
        process.env.NODE_ENV === 'production'
          ? await import('./set-attributes-from-props')
          : (require('./set-attributes-from-props') as typeof import('./set-attributes-from-props'))
      for (const [src, props] of scripts) {
        await new Promise<void>((resolve, reject) => {
          const el = document.createElement('script')
          if (props) {
            setAttributesFromProps(el, props)
          }
          if (src) {
            el.src = src
            el.onload = () => resolve()
            el.onerror = reject
          } else if (props) {
            el.innerHTML = props.children
            setTimeout(resolve)
          }
          document.head.appendChild(el)
        })
      }
    } catch (err) {
      console.error(err)
      // Still try to hydrate even if there's an error.
    }
  }
  hydrate()
}

export function appBootstrap(hydrate: () => void) {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  loadScriptsInSequence((self as any).__next_s, () => {
    // If the static shell is being debugged, skip hydration if the
    // `__nextppronly` query is present. This is only enabled when the
    // environment variable `__NEXT_EXPERIMENTAL_STATIC_SHELL_DEBUGGING` is
    // set to `1`. Otherwise the following is optimized out.
    if (process.env.__NEXT_EXPERIMENTAL_STATIC_SHELL_DEBUGGING === '1') {
      const search = new URLSearchParams(window.location.search)
      if (
        search.get('__nextppronly') === 'fallback' ||
        search.get('__nextppronly') === '1'
      ) {
        console.warn(
          `Skipping hydration due to __nextppronly=${search.get('__nextppronly')}`
        )
        return
      }
    }

    hydrate()
  })
}
