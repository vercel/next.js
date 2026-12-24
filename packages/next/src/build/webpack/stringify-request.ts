import type webpack from 'webpack'

export function stringifyRequest<T>(
  loaderContext: webpack.LoaderContext<T>,
  request: string
) {
  return JSON.stringify(
    loaderContext.utils.contextify(
      loaderContext.context || loaderContext.rootContext,
      request
    )
  )
}
