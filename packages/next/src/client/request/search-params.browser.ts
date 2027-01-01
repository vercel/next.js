import { createRenderSearchParamsFromClient as createProd } from './search-params.browser.prod'

export const createRenderSearchParamsFromClient =
  process.env.NODE_ENV === 'development'
    ? (
        require('./search-params.browser.dev') as typeof import('./search-params.browser.dev')
      ).createRenderSearchParamsFromClient
    : createProd
