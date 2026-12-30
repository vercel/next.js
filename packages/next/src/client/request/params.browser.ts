import { createRenderParamsFromClient as createProd } from './params.browser.prod'

export const createRenderParamsFromClient =
  process.env.NODE_ENV === 'development'
    ? (require('./params.browser.dev') as typeof import('./params.browser.dev'))
        .createRenderParamsFromClient
    : createProd
